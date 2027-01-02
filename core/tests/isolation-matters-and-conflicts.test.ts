import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  collectConfigDeprecationWarnings,
  ConflictReviewConfigSubSchema,
  CORE_API_VERSION,
  CORE_TENANT_MIGRATIONS,
  DOCUMENT_GENERATION_MIGRATION_0001,
  DOCUMENT_STORE_INTEGRATION_MIGRATION_0002,
  ExtensionHost,
  FirmConfigSubSchema,
  KEY_DATES_MIGRATION_0003,
  loadAndValidateTenantConfig,
  resolveTenantFromVerifiedToken,
  TenantMigrationRunner,
  validateMigrationCatalogueOrder,
  type PlatformExtension,
} from '@platform/core';
import tenantConfigJsonSchema from '../schemas/tenant-config.schema.json';
import type { Matter } from '../../src/domain/types';
import { createDefaultEmploymentRecord, migrateEmployeesToEmploymentRecords } from '../../src/domain/employment';
import { reconcileServerConflictMatches } from '../../src/domain/matterConflicts';
import { conflictStatusPillFromLegacy, legacyConflictStatusFromRecord, resolveMatterConflictCheckRecord } from '../../src/domain/matterOpeningRecord';
import { buildDefaultOrgStructure } from '../../src/domain/orgStructure';
import { getDefaultTenantRbacConfig, runWithActiveActorSession } from '../../src/server/rbacRuntime';
import {
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  getCatalogueRepository,
  getExtensionHostLoadErrors,
  getPlatformExtensionHost,
  setActiveTenantConfigForTesting,
} from '../../src/platform/tenantRuntime';
import { createSignedEntraSessionCookie, setTestEntraSessionOverride, verifySignedEntraSessionCookie } from '../../src/server/entraAuth';
import {
  completeClientCddRecord,
  createOrProposeKeyDateRecord,
  flagMatterWriteOff,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getMatterPmsViewBundle,
  getMatterRepository,
  getPartyRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
  liftMatterRestriction,
  listAuditEntriesForRecord,
  listFirmAuditEntriesPage,
  markEngagementLetterDrafted,
  recordCddChecklistItemRecord,
  recordInvoiceCreditControlAction,
  recordKeyDateNotApplicableRecord,
  recordManualSanctionsPepRecord,
  requestMatterBill,
  resetAllDemoData,
  runMatterConflictSearchRecord,
  saveMatterRecord,
  savePersonRecord,
  signOffMatterCostsRecord,
  startOrLoadClientCddRecord,
  transitionRegisterRecordService,
  updateMatterConflictRecord,
} from '../../src/server/services';
import {
  loadHomePageData,
  loadMatterDetailPageData,
  loadMatterFormPageData,
  loadMattersListPageData,
  loadTasksListPageData,
} from '../../src/server/pageLoaders';
import { getMatterFinanceRows } from '../../src/server/financeServices';
import { saveMatterAction } from '../../src/app/actions';
import { isActionDenied } from '../../src/domain/actionResult';
import { loadCommittedSeedStore } from '../../src/seed/seedSnapshot';
import { testDataResetContext } from '../../src/test/testTenantContexts';
import {
  auditEntriesForRecord,
  auditEntriesSince,
  getKeyDateRepository,
  markAuditPosition,
  runAsTestActor,
  testTenantCtx,
} from '../../src/server/testSupport/auditTestSupport';
import { tenantAToken } from './isolationTestSupport';

describe('Platform Architecture Standard — Two-Tenant Isolation & Contract Tests', () => {
  it('R144: async saveMatterRecord never reissues IDs on veto and serialises concurrent matter saves without losing either write', async () => {
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const targetMatter = store.matters.find((m) => m.id === 'M-000008')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookieVal = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
      const actorSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession,
      };

      const rawBaseCfg = getActiveTenantRawBaseConfig();
      setActiveTenantConfigForTesting({
        ...rawBaseCfg,
        enabledExtensions: ['nalf-slow-concurrency-ext'],
      });
      const activeHost = getPlatformExtensionHost();
      let hookMode: 'veto_after_50ms' | 'allow_after_50ms' = 'veto_after_50ms';
      let onHookEntered: (() => void) | null = null;
      let releaseHookFn: (() => void) | null = null;
      const releaseCurrentHook = () => {
        const fn = releaseHookFn;
        releaseHookFn = null;
        fn?.();
      };
      activeHost.registerExtension({
        manifest: {
          id: 'nalf-slow-concurrency-ext',
          name: 'Slow Concurrency Extension',
          version: '1.0.0',
          description: 'Waits for concurrent test latch during beforeMatterOpen',
          supportedCoreApiRange: '^2.0.0',
          permissions: ['matter:open:gate'],
          hooks: ['beforeMatterOpen'],
        },
        hooks: {
          beforeMatterOpen: async () => {
            const releasePromise = new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 2000);
              releaseHookFn = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            onHookEntered?.();
            await releasePromise;
            return {
              allowProceed: hookMode === 'allow_after_50ms',
              requiresPartnerSignOff: hookMode === 'veto_after_50ms',
              governanceWarnings:
                hookMode === 'veto_after_50ms'
                  ? ['Slow veto after 50ms']
                  : [],
            };
          },
        },
      });

      // Start slow vetoed save and wait until it is inside beforeMatterOpen
      const vetoHookEntered = new Promise<void>((resolve) => {
        onHookEntered = resolve;
      });
      const slowVetoPromise = runWithActiveActorSession(actorSession, async () =>
        saveMatterRecord(
          {
            ...targetMatter,
            conflictCheckRecord: {
              status: 'Cleared',
              outcomeLabel: 'Cleared by fee earner',
              declarationConfirmed: true,
              reviewerMessage: '',
              lastRunAtDisplay: '19 Nov 2026',
              lastRunById: carys.id,
              lastRunByName: `${carys.firstName} ${carys.surname}`,
              submittedAtDisplay: '19 Nov 2026',
              submittedById: carys.id,
              submittedByName: `${carys.firstName} ${carys.surname}`,
              approvedAtDisplay: '19 Nov 2026',
              approvedById: carys.id,
              approvedByName: `${carys.firstName} ${carys.surname}`,
              parties: [],
              matches: [],
              comments: [],
              runs: [],
            },
            parties: [
              ...(targetMatter.parties ?? []),
              {
                id: 'pt-slow-veto',
                name: 'Slow Veto Counterparty',
                role: 'Counterparty',
                linkedRecordId: null,
                entityType: 'person',
              },
            ],
          },
          { id: targetMatter.id, byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );

      // While slowVetoPromise is awaiting the hook, create a new matter (with an inline party) and update targetMatter's conflict record
      await vetoHookEntered;
      onHookEntered = null;
      const { id: _omittedTargetId, ...newMatterTemplate } = targetMatter;
      void _omittedTargetId;
      const concurrentNewMatterRes = await runWithActiveActorSession(
        actorSession,
        async () =>
          saveMatterRecord(
            {
              ...newMatterTemplate,
              title: 'Concurrent Draft Matter During Hook Wait',
              parties: [
                {
                  id: 'pt-concurrent-draft',
                  name: 'Concurrent Created Person',
                  role: 'Counterparty',
                  linkedRecordId: null,
                  entityType: 'person',
                },
              ],
            },
            { byId: carys.id, saveMode: 'draft' },
          ),
      );
      expect(concurrentNewMatterRes.errors).toBeUndefined();
      expect(concurrentNewMatterRes.matter).not.toBeNull();

      const baseConflict = targetMatter.conflictCheckRecord ?? {
        status: 'In progress' as const,
        outcomeLabel: 'Cleared by fee earner' as const,
        declarationConfirmed: true,
        reviewerMessage: '',
        lastRunAtDisplay: '04 Nov 2026',
        lastRunById: carys.id,
        lastRunByName: 'Carys Hughes',
        submittedAtDisplay: '04 Nov 2026',
        submittedById: carys.id,
        submittedByName: 'Carys Hughes',
        approvedAtDisplay: null,
        approvedById: null,
        approvedByName: null,
        parties: [],
        matches: [],
        comments: [],
        runs: [],
      };
      const concurrentConflictUpdate = await runWithActiveActorSession(
        actorSession,
        async () =>
          updateMatterConflictRecord(
            targetMatter.id,
            {
              ...baseConflict,
              reviewerMessage: 'Updated concurrently while hook was waiting',
            },
            carys.id,
          ),
      );
      expect(concurrentConflictUpdate.matter).not.toBeNull();

      releaseCurrentHook();
      const slowVetoRes = await slowVetoPromise;
      expect(slowVetoRes.matter).toBeNull();

      // Create another matter after the veto and verify no Matter or Person ID was issued twice
      const postVetoMatterRes = await runWithActiveActorSession(
        actorSession,
        async () =>
          saveMatterRecord(
            {
              ...newMatterTemplate,
              title: 'Post-Veto Draft Matter',
              parties: [
                {
                  id: 'pt-post-veto',
                  name: 'Post Veto Created Person',
                  role: 'Counterparty',
                  linkedRecordId: null,
                  entityType: 'person',
                },
              ],
            },
            { byId: carys.id, saveMode: 'draft' },
          ),
      );
      expect(postVetoMatterRes.errors).toBeUndefined();
      expect(postVetoMatterRes.matter).not.toBeNull();
      expect(postVetoMatterRes.matter!.id).not.toBe(
        concurrentNewMatterRes.matter!.id,
      );

      const allMatterIds = (
        await getMatterRepository().listAllMattersUnfiltered(testTenantCtx(carys.id))
      ).map((m) => m.id);
      expect(new Set(allMatterIds).size).toBe(allMatterIds.length);
      const allPersonIds = (
        await getPartyRepository().listAllPeople(testTenantCtx(carys.id))
      ).map((p) => p.id);
      expect(new Set(allPersonIds).size).toBe(allPersonIds.length);

      // Verify the concurrent conflict-record update on targetMatter is still intact
      const refreshedTarget = (await getMatterRepository().getMatterById<import('@/domain/types').Matter>(
        testTenantCtx(carys.id),
        targetMatter.id,
      ))!;
      expect(refreshedTarget.conflictCheckRecord?.reviewerMessage).toBe(
        'Updated concurrently while hook was waiting',
      );

      // Now verify that when a hook allows proceed after 50ms, a concurrent update to the same matter bumps row_version in PostgreSQL so saveMatterRecord refuses the stale save with MATTER_CONCURRENCY_CONFLICT and never overwrites the concurrent update
      hookMode = 'allow_after_50ms';
      // Wait until the save is inside the hook (after it has read its baseline) rather than a fixed delay
      const staleHookEntered = new Promise<void>((resolve) => {
        onHookEntered = resolve;
      });
      const staleSavePromise = runWithActiveActorSession(actorSession, async () =>
        saveMatterRecord(
          {
            ...refreshedTarget,
            title: 'Stale Overwrite Attempt',
          },
          { id: refreshedTarget.id, byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      await staleHookEntered;
      onHookEntered = null;
      const queuedUpdateRes = await runWithActiveActorSession(
        actorSession,
        async () =>
          updateMatterConflictRecord(
            refreshedTarget.id,
            {
              ...baseConflict,
              status: 'Cleared',
              reviewerMessage: 'Second concurrent update during allow hook',
            },
            carys.id,
          ),
      );
      expect(queuedUpdateRes.errors).toBeUndefined();
      expect(queuedUpdateRes.matter).not.toBeNull();
      releaseCurrentHook();
      const staleSaveRes = await staleSavePromise;
      expect(staleSaveRes.matter).toBeNull();
      expect(staleSaveRes.errors?.conflict).toMatch(
        /changed by someone else while you were saving/i,
      );
      const finalTarget = (await getMatterRepository().getMatterById<import('@/domain/types').Matter>(
        testTenantCtx(carys.id),
        refreshedTarget.id,
      ))!;
      expect(finalTarget.title).not.toBe('Stale Overwrite Attempt');
      expect(finalTarget.conflictCheckRecord?.reviewerMessage).toBe(
        'Second concurrent update during allow hook',
      );
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R147: referred conflict reviews route via conflictReview config, stay unassigned when unconfigured, and never assign or leak staff matter titles outside restrictedAccessUserIds', async () => {
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookieVal = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
      const actorSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession,
      };

      const rawBaseCfg = getActiveTenantRawBaseConfig();

      // (a) With conflictReview unconfigured (assigneeTeamKey: null, assigneeRoleKey: null), the review task is unassigned
      setActiveTenantConfigForTesting({
        ...rawBaseCfg,
        conflictReview: {
          assigneeTeamKey: null,
          assigneeRoleKey: null,
        },
      });
      const unconfiguredRes = await runWithActiveActorSession(
        actorSession,
        async () =>
          saveMatterRecord(
            {
              ...baseMatter,
              title: 'Unconfigured Conflict Review Matter',
              agreedFeeCapGbp: 5000,
              feeEstimateGbp: 5000,
            },
            {
              id: baseMatter.id,
              byId: carys.id,
              saveMode: 'submit_referred',
              estimateChangeReason: 'Adjusted estimate for conflict review test.',
            },
          ),
      );
      expect(unconfiguredRes.errors).toBeUndefined();
      expect(unconfiguredRes.matter).not.toBeNull();
      const unconfiguredTask = (
        await getTaskWorkflowRepository().listAllTasksUnfiltered(
          testTenantCtx(carys.id),
        )
      ).find(
        (t) =>
          t.linkedRecords.some((r) => r.recordId === baseMatter.id) &&
          t.title.includes('Unconfigured Conflict Review Matter'),
      );
      expect(unconfiguredTask).toBeDefined();
      expect(unconfiguredTask?.assignedPersonId).toBeNull();
      expect(unconfiguredTask?.assignedTeamId).toBeNull();

      // (b) On a staff matter where no risk team member is in restrictedAccessUserIds (and matter:restricted:access is revoked on risk team members), the task is never assigned to someone outside restrictedAccessUserIds and omits the client name and matter title
      setActiveTenantConfigForTesting(null);
      const staffEmployeeClient = store.people.find(
        (p) => p.isEmployee && p.id !== carys.id,
      )!;
      for (const p of store.people) {
        if (p.id !== carys.id) {
          p.permissionOverrides = {
            grant: p.permissionOverrides?.grant ?? [],
            revoke: ['matter:restricted:access'],
          };
          await getPartyRepository().putPerson(testTenantCtx(carys.id), p);
        }
      }

      const { id: _omittedBaseId, ...staffMatterTemplate } = baseMatter;
      void _omittedBaseId;
      const staffReferredRes = await runWithActiveActorSession(
        actorSession,
        async () =>
          saveMatterRecord(
            {
              ...staffMatterTemplate,
              engagementLetterStatus: 'Sent',
              engagementLetterSignedAt: null,
              title: 'Confidential Staff Disciplinary Matter',
              clientId: staffEmployeeClient.id,
              agreedFeeCapGbp: 5000,
              feeEstimateGbp: 5000,
              responsiblePartnerId: carys.id,
              supervisingPartnerId: carys.id,
              leadFeeEarnerId: carys.id,
              teamMemberIds: [carys.id],
            },
            { byId: carys.id, saveMode: 'submit_referred' },
          ),
      );
      expect(staffReferredRes.errors).toBeUndefined();
      expect(staffReferredRes.matter).not.toBeNull();
      expect(staffReferredRes.matter!.isStaffMatter).toBe(true);
      const staffTask = (
        await getTaskWorkflowRepository().listAllTasksUnfiltered(
          testTenantCtx(carys.id),
        )
      ).find((t) =>
        t.linkedRecords.some((r) => r.recordId === staffReferredRes.matter!.id),
      );
      expect(staffTask).toBeDefined();
      if (staffTask?.assignedPersonId) {
        expect(staffReferredRes.matter!.restrictedAccessUserIds).toContain(
          staffTask.assignedPersonId,
        );
      } else {
        expect(staffTask?.assignedPersonId).toBeNull();
        expect(staffTask?.title).not.toContain(
          'Confidential Staff Disciplinary Matter',
        );
        expect(staffTask?.title).not.toContain(staffEmployeeClient.surname);
        expect(staffTask?.description).not.toContain(
          'Confidential Staff Disciplinary Matter',
        );
      }
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R152: production loaders and server endpoints filter out staff and ethical-wall matters, linked tasks, links, notes, audit, and PMS rows for non-participants and block tampered matter IDs', async () => {
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const outsiderFeeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== carys.id &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const staffClient = store.people.find(
        (p) =>
          p.isEmployee && p.id !== carys.id && p.id !== outsiderFeeEarner.id,
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookieVal = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
      const carysSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession,
      };

      const { id: _omittedId, ...rawMatterTemplate } = baseMatter;
      void _omittedId;
      const matterTemplate = {
        ...rawMatterTemplate,
        engagementLetterStatus: 'Sent' as const,
        engagementLetterSignedAt: null,
        conflictCheckRecord: rawMatterTemplate.conflictCheckRecord ?? {
          status: 'Cleared' as const,
          outcomeLabel: 'Cleared by fee earner' as const,
          declarationConfirmed: true,
          reviewerMessage: '',
          lastRunAtDisplay: '19 Nov 2026',
          lastRunById: carys.id,
          lastRunByName: 'Carys Hughes',
          submittedAtDisplay: '19 Nov 2026',
          submittedById: carys.id,
          submittedByName: 'Carys Hughes',
          approvedAtDisplay: null,
          approvedById: null,
          approvedByName: null,
          parties: [],
          matches: [],
          comments: [],
          runs: [],
        },
      };

      // Create a staff matter and an ethical-wall matter owned by Carys (outsiderFeeEarner is NOT a participant)
      const staffRes = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            title: 'R152 Secret Staff Matter',
            clientId: staffClient.id,
            responsiblePartnerId: carys.id,
            supervisingPartnerId: carys.id,
            leadFeeEarnerId: carys.id,
            teamMemberIds: [carys.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
          },
          { byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(staffRes.matter?.isStaffMatter).toBe(true);
      const staffMatterId = staffRes.matter!.id;

      const wallRes = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            title: 'R152 Secret Ethical Wall Matter',
            responsiblePartnerId: carys.id,
            supervisingPartnerId: carys.id,
            leadFeeEarnerId: carys.id,
            teamMemberIds: [carys.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            conflictCheckRecord: {
              status: 'Cleared',
              outcomeLabel: 'Cleared by fee earner',
              declarationConfirmed: true,
              reviewerMessage: '',
              lastRunAtDisplay: '04 Nov 2026',
              lastRunById: carys.id,
              lastRunByName: 'Carys Hughes',
              submittedAtDisplay: null,
              submittedById: null,
              submittedByName: null,
              approvedAtDisplay: null,
              approvedById: null,
              approvedByName: null,
              parties: [],
              matches: [
                {
                  id: 'm-wall-152',
                  partyId: 'pt-wall-1',
                  partyName: 'Barrier Match',
                  matchedRecordType: 'organisation',
                  matchedRecordId: 'O-000001',
                  matchedRecordName: 'Barrier Match',
                  strength: 'Exact',
                  whereFound: 'Organisation register',
                  responsiblePartnerId: carys.id,
                  responsiblePartnerName: 'Carys Hughes',
                  dateLabel: '04 Nov 2026',
                  disposition: 'potential_conflict',
                  note: 'Ethical wall required',
                  reviewerDecision: 'approve_with_conditions',
                  reviewerConditionType: 'information_barrier',
                  reviewerNote: 'Ethical wall required',
                  reviewedById: carys.id,
                  reviewedByName: 'Carys Hughes',
                  reviewedAt: '04 Nov 2026',
                },
              ],
              comments: [],
              runs: [],
            },
          },
          { byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(wallRes.matter?.hasEthicalWall).toBe(true);
      const wallMatterId = wallRes.matter!.id;

      // Participant (Carys) sees both matters in Home (via fee_earner my_active_matters) and Matters loaders
      const [carysHome, carysMattersList] = await runWithActiveActorSession(
        carysSession,
        async () =>
          Promise.all([
            loadHomePageData(carys.id, { previewRole: 'fee_earner' }),
            loadMattersListPageData(carys.id, { pageSize: 200 }),
          ]),
      );
      expect(carysHome.matters.some((m) => m.id === staffMatterId)).toBe(true);
      expect(carysHome.matters.some((m) => m.id === wallMatterId)).toBe(true);
      expect(carysMattersList.matters.some((m) => m.id === staffMatterId)).toBe(
        true,
      );
      expect(carysMattersList.matters.some((m) => m.id === wallMatterId)).toBe(
        true,
      );

      // Non-participant fee earner does NOT see either matter, nor linked tasks, links, notes, audit, or PMS summary rows
      const outsiderCookie = createSignedEntraSessionCookie({
        personId: outsiderFeeEarner.id,
        tenantId: 'not-a-law-firm',
        oid:
          outsiderFeeEarner.entraObjectId ??
          '00000000-0000-4000-8000-000000000099',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: outsiderFeeEarner.id,
        email:
          outsiderFeeEarner.emails[0]?.address ??
          'outsider@notalawfirm.example',
        displayName: 'Outsider Fee Earner',
        entraRoles: ['fee_earner'],
        mappedRoles: ['fee_earner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const outsiderVerified = verifySignedEntraSessionCookie(outsiderCookie)!;
      const outsiderSession = {
        personId: outsiderFeeEarner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['fee_earner'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: outsiderVerified,
      };

      const [
        outsiderHome,
        outsiderMattersList,
        outsiderTasksList,
        outsiderStaffDetail,
        outsiderWallDetail,
      ] = await runWithActiveActorSession(outsiderSession, async () =>
        Promise.all([
          loadHomePageData(outsiderFeeEarner.id),
          loadMattersListPageData(outsiderFeeEarner.id, { pageSize: 200 }),
          loadTasksListPageData(outsiderFeeEarner.id, {
            statusFilter: 'all',
            pageSize: 200,
          }),
          loadMatterDetailPageData(outsiderFeeEarner.id, staffMatterId),
          loadMatterDetailPageData(outsiderFeeEarner.id, wallMatterId),
        ]),
      );
      expect(outsiderHome.matters.some((m) => m.id === staffMatterId)).toBe(
        false,
      );
      expect(outsiderHome.matters.some((m) => m.id === wallMatterId)).toBe(
        false,
      );
      expect(
        outsiderMattersList.matters.some((m) => m.id === staffMatterId),
      ).toBe(false);
      expect(
        outsiderMattersList.matters.some((m) => m.id === wallMatterId),
      ).toBe(false);
      expect(outsiderStaffDetail).toBeNull();
      expect(outsiderWallDetail).toBeNull();
      expect(
        outsiderHome.tasks.some((t) =>
          t.linkedRecords.some(
            (r) => r.recordId === staffMatterId || r.recordId === wallMatterId,
          ),
        ),
      ).toBe(false);
      expect(
        outsiderTasksList.tasks.some((t) =>
          t.linkedRecords.some(
            (r) => r.recordId === staffMatterId || r.recordId === wallMatterId,
          ),
        ),
      ).toBe(false);
      for (const restrictedId of [staffMatterId, wallMatterId]) {
        expect(
          await runWithActiveActorSession(outsiderSession, async () =>
            listAuditEntriesForRecord('matter', restrictedId, outsiderFeeEarner.id),
          ),
        ).toEqual([]);
      }
      const outsiderFirmAudit = await runWithActiveActorSession(outsiderSession, async () =>
        listFirmAuditEntriesPage(outsiderFeeEarner.id, { limit: 2000 }),
      );
      expect(
        outsiderFirmAudit.entries.some(
          (a) => a.recordId === staffMatterId || a.recordId === wallMatterId,
        ),
      ).toBe(false);
      const outsiderRows = await runWithActiveActorSession(outsiderSession, () =>
        getMatterFinanceRows(outsiderFeeEarner.id),
      );
      expect(isActionDenied(outsiderRows)).toBe(false);
      if (!isActionDenied(outsiderRows)) {
        expect(
          outsiderRows.pmsSummaryByMatterId[staffMatterId],
        ).toBeUndefined();
        expect(
          outsiderRows.pmsSummaryByMatterId[wallMatterId],
        ).toBeUndefined();
      }

      // Direct PMS bundle lookup and tampered-ID actions by non-participant fail closed
      const outsiderPmsView = await runWithActiveActorSession(outsiderSession, () =>
        getMatterPmsViewBundle(staffMatterId, outsiderFeeEarner.id),
      );
      expect(isActionDenied(outsiderPmsView)).toBe(true);
      if (isActionDenied(outsiderPmsView)) {
        expect(outsiderPmsView.code).toBe('FORBIDDEN');
      }
      expect(
        (await runWithActiveActorSession(outsiderSession, async () =>
          markEngagementLetterDrafted(staffMatterId, outsiderFeeEarner.id),
        )).matter,
      ).toBeNull();
      expect(
        (await runWithActiveActorSession(outsiderSession, async () =>
          liftMatterRestriction(
            staffMatterId,
            'staff_matter',
            'Tampered ID attempt',
            outsiderFeeEarner.id,
          ),
        )).matter,
      ).toBeNull();
      const kdTampered = await runWithActiveActorSession(outsiderSession, async () =>
        createOrProposeKeyDateRecord(
          {
            matterId: staffMatterId,
            keyDateTypeId: 'court_hearing',
            title: 'Tampered Key Date',
            dueDate: '2027-01-15',
            teamId: 'TM-000001',
            responsiblePersonIds: [outsiderFeeEarner.id],
          },
          outsiderFeeEarner.id,
        ),
      );
      expect(kdTampered.keyDate).toBeUndefined();
      expect(kdTampered.error).toMatch(/Forbidden|not found/i);
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R144: hiring a matter client via savePersonRecord while beforeMatterOpen is awaiting serialises concurrent matter saves without losing either write', async () => {
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const externalClient = store.people.find(
        (p) => !p.isEmployee && !p.employment,
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookieVal = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
      const carysSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession,
      };

      const { id: _omittedId, ...matterTemplate } = baseMatter;
      void _omittedId;
      const draftRes = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            matterNumber: 'DRAFT',
            openedAt: null,
            engagementLetterStatus: 'Sent',
            engagementLetterSignedAt: null,
            fieldValues: {},
            title: 'R144 Concurrent Client Hire Matter',
            clientId: externalClient.id,
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            conflictCheckRecord: {
              status: 'In progress',
              outcomeLabel: 'Pending',
              declarationConfirmed: false,
              reviewerMessage: '',
              lastRunAtDisplay: '19 Nov 2026',
              lastRunById: carys.id,
              lastRunByName: `${carys.firstName} ${carys.surname}`,
              submittedAtDisplay: null,
              submittedById: null,
              submittedByName: null,
              approvedAtDisplay: null,
              approvedById: null,
              approvedByName: null,
              parties: [],
              matches: [],
              comments: [],
              runs: [],
            },
          },
          { byId: carys.id, saveMode: 'draft' },
        ),
      );
      const draftMatter = draftRes.matter!;

      const rawBaseCfg = getActiveTenantRawBaseConfig();
      setActiveTenantConfigForTesting({
        ...rawBaseCfg,
        enabledExtensions: ['nalf-slow-hire-race-ext'],
      });
      let hireHookEnteredResolve: (() => void) | null = null;
      const hireHookEntered = new Promise<void>((resolve) => {
        hireHookEnteredResolve = resolve;
      });
      let releaseHireHookFn: (() => void) | null = null;
      const releaseHireHook = () => {
        const fn = releaseHireHookFn;
        releaseHireHookFn = null;
        fn?.();
      };
      getPlatformExtensionHost().registerExtension({
        manifest: {
          id: 'nalf-slow-hire-race-ext',
          name: 'Slow Hire Race Extension',
          version: '1.0.0',
          description: 'Waits for concurrent hire latch during beforeMatterOpen for client hire race',
          supportedCoreApiRange: '^2.0.0',
          permissions: ['matter:open:gate'],
          hooks: ['beforeMatterOpen'],
        },
        hooks: {
          beforeMatterOpen: async () => {
            const releasePromise = new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 2000);
              releaseHireHookFn = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            hireHookEnteredResolve?.();
            await releasePromise;
            return {
              allowProceed: true,
              requiresPartnerSignOff: false,
              governanceWarnings: [],
            };
          },
        },
      });
      const hireRaceSavePromise = runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...draftMatter,
            title: 'R144 Concurrent Client Hire Matter Opened',
          },
          { id: draftMatter.id, byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      // Wait until the save is inside the hook rather than a fixed delay
      await hireHookEntered;
      const hireRes = await runAsTestActor('P-000004', () =>
        savePersonRecord(
          {
            ...externalClient,
            firstName: externalClient.firstName,
            surname: externalClient.surname,
            dateOfBirth: externalClient.dateOfBirth || '1988-04-10',
            isEmployee: true,
          },
          {
            id: externalClient.id,
            byId: 'P-000004',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              ...carys.employment!,
              employeeNumber: 'EMP-HIRE-144',
              status: 'Active',
              feeEarner: carys.employment?.feeEarner
                ? {
                    ...carys.employment.feeEarner,
                    timekeeperCode: 'FE-HIRE-144',
                  }
                : null,
            },
          },
        ),
      );
      expect(hireRes.errors).toBeUndefined();
      expect(hireRes.person?.isEmployee).toBe(true);
      releaseHireHook();
      // Hiring the client updates the matter's staff-matter restriction metadata in PostgreSQL
      // (incrementing row_version), so the in-flight saveMatterRecord fails optimistic concurrency
      // control with MATTER_CONCURRENCY_CONFLICT and isStaffMatter remains true.
      const hireRaceSaveRes = await hireRaceSavePromise;
      expect(hireRaceSaveRes.matter).toBeNull();
      expect(hireRaceSaveRes.errors?.conflict).toMatch(
        /changed by someone else while you were saving/i,
      );
      const finalDraftMatter = (await getMatterRepository().getMatterById(
        testTenantCtx(draftMatter.responsiblePartnerId || carys.id),
        draftMatter.id,
      ))!;
      expect(finalDraftMatter.title).toBe('R144 Concurrent Client Hire Matter');
      expect(finalDraftMatter.isStaffMatter).toBe(true);
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('rejects a save based on a stale row_version (S0-16)', async () => {
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookieVal = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
      const carysSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession,
      };

      const initialRowVersion = baseMatter.rowVersion ?? 1;

      // Save 1 succeeds and increments rowVersion
      const save1Res = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...baseMatter,
            title: 'R448 Save 1 Updated Title',
          },
          {
            id: baseMatter.id,
            byId: carys.id,
            expectedRowVersion: initialRowVersion,
          },
        ),
      );
      expect(save1Res.errors).toBeUndefined();
      expect(save1Res.matter).not.toBeNull();
      expect(save1Res.matter!.rowVersion).toBe(initialRowVersion + 1);

      // Save 2 with stale initialRowVersion is rejected with both code and message
      const staleSaveRes = await runWithActiveActorSession(
        carysSession,
        async () =>
          saveMatterRecord(
            {
              ...baseMatter,
              title: 'R448 Stale Save Should Fail',
            },
            {
              id: baseMatter.id,
              byId: carys.id,
              expectedRowVersion: initialRowVersion,
            },
          ),
      );
      expect(staleSaveRes.matter).toBeNull();
      expect(staleSaveRes).toMatchObject({
        code: 'MATTER_CONCURRENCY_CONFLICT',
        message: expect.stringMatching(/MATTER_CONCURRENCY_CONFLICT:.*changed by someone else/i),
      });
      expect(staleSaveRes.errors?.conflict).toMatch(
        /MATTER_CONCURRENCY_CONFLICT:.*changed by someone else/i,
      );

      // Verify the winning title from Save 1 remains intact
      const afterStale = (await getMatterRepository().getMatterById(
        testTenantCtx(carys.id),
        baseMatter.id,
      ))!;
      expect(afterStale.title).toBe('R448 Save 1 Updated Title');
      expect(afterStale.rowVersion).toBe(initialRowVersion + 1);
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R153: updateMatterConflictRecord enforces risk:view, never opens a draft matter, never satisfies partnerSignOffCompleted via Cleared, and preserves stored comments and server timestamps', async () => {
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== carys.id &&
          (p.roles ?? []).includes('fee_earner') &&
          !(p.roles ?? []).includes('risk_compliance') &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin'),
      )!;
      const externalClient = store.people.find(
        (p) => !p.isEmployee && !p.employment,
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookieVal = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
      const carysSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession,
      };
      const feCookie = createSignedEntraSessionCookie({
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        oid: feeEarner.entraObjectId ?? '00000000-0000-4000-8000-000000000088',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: feeEarner.id,
        email: feeEarner.emails[0]?.address ?? 'fe@notalawfirm.example',
        displayName: 'Fee Earner',
        entraRoles: ['fee_earner'],
        mappedRoles: ['fee_earner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const feSession = {
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['fee_earner'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(feCookie)!,
      };

      const { id: _omittedId, ...matterTemplate } = baseMatter;
      void _omittedId;
      const draftRes = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            matterNumber: 'DRAFT',
            openedAt: null,
            engagementLetterStatus: 'Sent',
            engagementLetterSignedAt: null,
            fieldValues: {},
            title: 'R153 Draft Matter',
            clientId: externalClient.id,
            leadFeeEarnerId: feeEarner.id,
            teamMemberIds: [carys.id, feeEarner.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
          },
          { byId: carys.id, saveMode: 'draft' },
        ),
      );
      const draftMatter = draftRes.matter!;
      expect(draftMatter.matterNumber).toMatch(/^DRAFT/);

      // (a) A fee earner without risk:view cannot set status to 'Approved' or 'Declined'
      const unauthorizedApprove = await runWithActiveActorSession(feSession, async () =>
        updateMatterConflictRecord(
          draftMatter.id,
          {
            status: 'Approved',
            outcomeLabel: 'Approved by Risk & Compliance',
            declarationConfirmed: true,
            reviewerMessage: 'Self-approving without risk:view',
            lastRunAtDisplay: '01 Jan 1999',
            lastRunById: feeEarner.id,
            lastRunByName: 'Fee Earner',
            submittedAtDisplay: '01 Jan 1999',
            submittedById: feeEarner.id,
            submittedByName: 'Fee Earner',
            approvedAtDisplay: '01 Jan 1999',
            approvedById: 'P-FORGED',
            approvedByName: 'Forged Approver',
            parties: [],
            matches: [],
            comments: [],
            runs: [],
          },
          feeEarner.id,
        ),
      );
      expect(unauthorizedApprove.matter).toBeNull();
      expect(unauthorizedApprove.errors?.permission).toMatch(/risk:view/i);

      // (b) A fee earner without risk:view sets status: 'Cleared' via updateMatterConflictRecord, then tries to open the matter above the extension threshold (50,000 GBP) without partnerCostSignOffCompleted -> beforeMatterOpen blocks opening
      const feClearedRes = await runWithActiveActorSession(feSession, async () =>
        updateMatterConflictRecord(
          draftMatter.id,
          {
            status: 'Cleared',
            outcomeLabel: 'Cleared by fee earner',
            declarationConfirmed: true,
            reviewerMessage: 'Fee earner cleared conflict check',
            lastRunAtDisplay: '01 Jan 1999',
            lastRunById: feeEarner.id,
            lastRunByName: 'Fee Earner',
            submittedAtDisplay: '01 Jan 1999',
            submittedById: 'P-FORGED',
            submittedByName: 'Forged Submitter',
            approvedAtDisplay: '01 Jan 1999',
            approvedById: 'P-FORGED',
            approvedByName: 'Forged Approver',
            parties: [],
            matches: [],
            comments: [
              {
                id: 'cmt-initial-153',
                authorId: 'P-FORGED',
                authorName: 'Forged Author',
                authorRole: 'Forged Role',
                atDisplay: '01 Jan 1999',
                text: 'Original stored comment text',
              },
            ],
            runs: [],
          },
          feeEarner.id,
        ),
      );
      expect(feClearedRes.matter).not.toBeNull();
      expect(feClearedRes.matter!.conflictClearedById).toBeNull();
      expect(feClearedRes.matter!.conflictCheckRecord?.submittedAtDisplay).not.toBe(
        '01 Jan 1999',
      );
      expect(feClearedRes.matter!.conflictCheckRecord?.comments[0]).toMatchObject({
        id: 'cmt-initial-153',
        authorId: feeEarner.id,
        text: 'Original stored comment text',
      });
      expect(
        feClearedRes.matter!.conflictCheckRecord?.comments[0]?.atDisplay,
      ).not.toBe('01 Jan 1999');

      const highFeeOpenAttempt = await runWithActiveActorSession(
        feSession,
        async () =>
          saveMatterRecord(
            {
              ...feClearedRes.matter!,
              feeEstimateGbp: 50000,
              agreedFeeCapGbp: 50000,
              fieldValues: {
                ...feClearedRes.matter!.fieldValues,
                partnerCostSignOffCompleted: false,
              },
            },
            { id: draftMatter.id, byId: feeEarner.id, saveMode: 'submit_cleared' },
          ),
      );
      expect(highFeeOpenAttempt.matter).toBeNull();
      expect(highFeeOpenAttempt.errors?.costsGovernance).toBeDefined();

      // (c) Authorised reviewer (Carys) approves the conflict check: existing comment is preserved verbatim even if the caller edits or omits it, and approvedAtDisplay is server-stamped
      const authorizedApprove = await runWithActiveActorSession(carysSession, async () =>
        updateMatterConflictRecord(
          draftMatter.id,
          {
            status: 'Approved',
            outcomeLabel: 'Approved by Risk & Compliance',
            declarationConfirmed: true,
            reviewerMessage: 'Approved by authorised reviewer',
            lastRunAtDisplay: '01 Jan 1999',
            lastRunById: carys.id,
            lastRunByName: 'Carys Hughes',
            submittedAtDisplay: '01 Jan 1999',
            submittedById: feeEarner.id,
            submittedByName: 'Fee Earner',
            approvedAtDisplay: '01 Jan 1999',
            approvedById: 'P-FORGED',
            approvedByName: 'Forged Approver (COLP)',
            parties: [],
            matches: [],
            comments: [
              {
                id: 'cmt-initial-153',
                authorId: carys.id,
                authorName: 'Tampered Author',
                authorRole: 'Tampered Role',
                atDisplay: '01 Jan 1999',
                text: 'Tampered message text',
              },
              {
                id: 'cmt-reviewer-153',
                authorId: 'P-FORGED',
                authorName: 'Forged Reviewer',
                authorRole: 'Forged Role',
                atDisplay: '01 Jan 1999',
                text: 'Reviewer sign-off note',
              },
            ],
            runs: [],
          },
          carys.id,
        ),
      );
      expect(authorizedApprove.matter).not.toBeNull();
      expect(authorizedApprove.matter!.matterNumber).toMatch(/^DRAFT/);
      expect(authorizedApprove.matter!.conflictClearedById).toBe(carys.id);
      expect(
        authorizedApprove.matter!.conflictCheckRecord?.approvedById,
      ).toBe(carys.id);
      expect(
        authorizedApprove.matter!.conflictCheckRecord?.approvedAtDisplay,
      ).not.toBe('01 Jan 1999');
      expect(
        authorizedApprove.matter!.conflictCheckRecord?.approvedByName,
      ).not.toContain('(COLP)');
      expect(
        authorizedApprove.matter!.conflictCheckRecord?.comments,
      ).toHaveLength(2);
      expect(
        authorizedApprove.matter!.conflictCheckRecord?.comments[0],
      ).toMatchObject({
        id: 'cmt-initial-153',
        authorId: feeEarner.id,
        text: 'Original stored comment text',
      });
      expect(
        authorizedApprove.matter!.conflictCheckRecord?.comments[1],
      ).toMatchObject({
        id: 'cmt-reviewer-153',
        authorId: carys.id,
        text: 'Reviewer sign-off note',
      });
      expect(
        authorizedApprove.matter!.conflictCheckRecord?.comments[1]?.atDisplay,
      ).not.toBe('01 Jan 1999');
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R159: lifting staff_matter restriction persists across subsequent saveMatterRecord calls and re-applies when a new working employee participant is added', async () => {
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const empClient1 = store.people.find(
        (p) => p.isEmployee && p.id !== carys.id,
      )!;
      const empClient2 = store.people.find(
        (p) => p.isEmployee && p.id !== carys.id && p.id !== empClient1.id,
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookieVal = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
      const carysSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession,
      };

      const { id: _omittedId, ...rawMatterTemplate } = baseMatter;
      void _omittedId;
      const matterTemplate = {
        ...rawMatterTemplate,
        engagementLetterStatus: 'Sent' as const,
        engagementLetterSignedAt: null,
        conflictCheckRecord: rawMatterTemplate.conflictCheckRecord ?? {
          status: 'Cleared' as const,
          outcomeLabel: 'Cleared by fee earner' as const,
          declarationConfirmed: true,
          reviewerMessage: '',
          lastRunAtDisplay: '19 Nov 2026',
          lastRunById: carys.id,
          lastRunByName: 'Carys Hughes',
          submittedAtDisplay: '19 Nov 2026',
          submittedById: carys.id,
          submittedByName: 'Carys Hughes',
          approvedAtDisplay: null,
          approvedById: null,
          approvedByName: null,
          parties: [],
          matches: [],
          comments: [],
          runs: [],
        },
      };
      const staffMatterRes = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            title: 'R159 Staff Matter Lift Persistence',
            clientId: empClient1.id,
            responsiblePartnerId: carys.id,
            supervisingPartnerId: carys.id,
            leadFeeEarnerId: carys.id,
            teamMemberIds: [carys.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
          },
          { byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      const staffMatter = staffMatterRes.matter!;
      expect(staffMatter.isStaffMatter).toBe(true);

      const liftedRes = await runWithActiveActorSession(carysSession, async () =>
        liftMatterRestriction(
          staffMatter.id,
          'staff_matter',
          'Approved lift for R159 test',
          carys.id,
        ),
      );
      expect(liftedRes.matter?.isStaffMatter).toBe(false);

      const resaveSameEmp = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...liftedRes.matter!,
            title: 'R159 Staff Matter After Lift Resave',
          },
          { id: staffMatter.id, byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(resaveSameEmp.matter?.isStaffMatter).toBe(false);

      const resaveNewEmp = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...resaveSameEmp.matter!,
            additionalClientIds: [empClient2.id],
          },
          { id: staffMatter.id, byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(resaveNewEmp.matter?.isStaffMatter).toBe(true);
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R108: bad manifest JSON or unregistered enabled extensions record declaredHooks: null and block submit_cleared', async () => {
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000008')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const cookieVal = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const verifiedSession = verifySignedEntraSessionCookie(cookieVal)!;
      const carysSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: verifiedSession.mappedRoles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession,
      };

      const rawBaseCfg = getActiveTenantRawBaseConfig();
      const tmpBadExtDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'nalf-bad-ext-'),
      );
      const prevPkgDir = process.env.PLATFORM_TENANT_PACKAGE_DIR;
      try {
        fs.mkdirSync(path.join(tmpBadExtDir, 'config'), { recursive: true });
        const badJsonSubDir = path.join(
          tmpBadExtDir,
          'extensions',
          'bad-json-ext',
        );
        fs.mkdirSync(badJsonSubDir, { recursive: true });
        fs.writeFileSync(
          path.join(badJsonSubDir, 'manifest.json'),
          '{ invalid json',
          'utf8',
        );
        fs.writeFileSync(
          path.join(tmpBadExtDir, 'config', 'base.json'),
          JSON.stringify({
            ...rawBaseCfg,
            enabledExtensions: ['bad-json-ext', 'enabled-no-folder-ext'],
          }),
          'utf8',
        );
        process.env.PLATFORM_TENANT_PACKAGE_DIR = tmpBadExtDir;
        setActiveTenantConfigForTesting(null);
        getPlatformExtensionHost();
        const loadErrors = getExtensionHostLoadErrors();
        expect(
          loadErrors.some(
            (e) =>
              e.extensionId === 'bad-json-ext' && e.declaredHooks === null,
          ),
        ).toBe(true);
        expect(
          loadErrors.some(
            (e) =>
              e.extensionId === 'enabled-no-folder-ext' &&
              e.declaredHooks === null,
          ),
        ).toBe(true);

        const blockedRes = await runWithActiveActorSession(carysSession, async () =>
          saveMatterRecord(
            {
              ...baseMatter,
              conflictCheckRecord: {
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
                declarationConfirmed: true,
                reviewerMessage: '',
                lastRunAtDisplay: '19 Nov 2026',
                lastRunById: carys.id,
                lastRunByName: `${carys.firstName} ${carys.surname}`,
                submittedAtDisplay: '19 Nov 2026',
                submittedById: carys.id,
                submittedByName: `${carys.firstName} ${carys.surname}`,
                approvedAtDisplay: '19 Nov 2026',
                approvedById: carys.id,
                approvedByName: `${carys.firstName} ${carys.surname}`,
                parties: [],
                matches: [],
                comments: [],
                runs: [],
              },
            },
            { id: baseMatter.id, byId: carys.id, saveMode: 'submit_cleared' },
          ),
        );
        expect(blockedRes.matter).toBeNull();
        expect(blockedRes.errors?.extensions).toBe(
          "A required opening check couldn't run. Please contact your administrator.",
        );
      } finally {
        if (prevPkgDir === undefined) {
          delete process.env.PLATFORM_TENANT_PACKAGE_DIR;
        } else {
          process.env.PLATFORM_TENANT_PACKAGE_DIR = prevPkgDir;
        }
        setActiveTenantConfigForTesting(null);
        fs.rmSync(tmpBadExtDir, { recursive: true, force: true });
      }
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R155: PostgreSQL party repository preserves multi-role assignments in order for risk and compliance officers', async () => {
    try {
      const store = loadCommittedSeedStore();
      const multiRolePerson = store.people.find((p) => p.id === 'P-000009')!;
      multiRolePerson.roles = ['risk_compliance', 'partner', 'fee_earner'];
      await getPartyRepository().putPerson(
        testTenantCtx('P-000001'),
        multiRolePerson,
      );
      const reloadedPerson = (await getPartyRepository().getPersonById<typeof multiRolePerson>(
        testTenantCtx('P-000001'),
        'P-000009',
      ))!;
      expect(reloadedPerson.roles).toEqual([
        'risk_compliance',
        'partner',
        'fee_earner',
      ]);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R157: globalThis.__oneSquaredTenantTestBaseConfig is ignored and setActiveTenantConfigForTesting throws SECURITY_ERROR in production', () => {
    const rawBaseCfg = getActiveTenantRawBaseConfig();
    try {
      (globalThis as Record<string, unknown>).__oneSquaredTenantTestBaseConfig =
        {
          tenantId: 'injected-via-globalthis',
        };
      expect(getActiveTenantConfiguration().tenantId).toBe('not-a-law-firm');
      delete (globalThis as Record<string, unknown>)
        .__oneSquaredTenantTestBaseConfig;

      const prevNodeEnv = process.env.NODE_ENV;
      try {
        (process.env as Record<string, string | undefined>).NODE_ENV =
          'production';
        expect(() => setActiveTenantConfigForTesting(rawBaseCfg)).toThrow(
          /SECURITY_ERROR/,
        );
      } finally {
        (process.env as Record<string, string | undefined>).NODE_ENV =
          prevNodeEnv;
      }
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R160: executeMatterCostsHookSync fails closed when a beforeMatterOpen hook returns a Promise', () => {
    const syncHost = new ExtensionHost({ coreApiVersion: CORE_API_VERSION });
    syncHost.registerExtension({
      manifest: {
        id: 'async-in-sync-ext',
        name: 'Async Hook In Sync Caller',
        version: '1.0.0',
        description: 'Returns a Promise from beforeMatterOpen',
        supportedCoreApiRange: '^2.0.0',
        permissions: ['matter:open:gate'],
        hooks: ['beforeMatterOpen'],
      },
      hooks: {
        beforeMatterOpen: (() =>
          Promise.resolve({
            allowProceed: true,
            requiresPartnerSignOff: false,
            governanceWarnings: [],
          })) as unknown as NonNullable<
          PlatformExtension['hooks']['beforeMatterOpen']
        >,
      },
    });
    const syncCtx = resolveTenantFromVerifiedToken({
      verifiedToken: tenantAToken,
      hostingMode: 'multi_tenant',
      environment: 'dev',
      correlationId: 'corr-sync-promise-001',
    });
    const syncOutcome = syncHost.executeMatterCostsHookSync(
      'beforeMatterOpen',
      syncCtx,
      {
        ...getActiveTenantConfiguration(),
        enabledExtensions: ['async-in-sync-ext'],
      },
      {
        matterId: 'M-000011',
        workBasis: 'capped',
        estimatedFeeGbp: 5000,
        disbursementsTotalGbp: 0,
        partnerSignOffCompleted: true,
      },
    );
    expect(syncOutcome.allowProceed).toBe(false);
  });

  it('R161: conflictReview and firm schemas enforce parity and migration rollback checks CORE_TENANT_MIGRATIONS', async () => {
    const crJsonProps = tenantConfigJsonSchema.properties.conflictReview.properties;
    expect(crJsonProps.assigneeTeamKey.minLength).toBe(1);
    expect(crJsonProps.assigneeRoleKey.minLength).toBe(1);
    expect(() =>
      ConflictReviewConfigSubSchema.parse({
        assigneeTeamKey: '',
        assigneeRoleKey: null,
      }),
    ).toThrow();
    expect(() =>
      ConflictReviewConfigSubSchema.parse({
        assigneeTeamKey: 'TM-000009',
        assigneeRoleKey: 'INVALID UPPERCASE ROLE',
      }),
    ).toThrow();
    expect(() =>
      FirmConfigSubSchema.parse({
        contactEmail: 'not-an-email',
        website: '',
      }),
    ).toThrow();
    expect(() =>
      FirmConfigSubSchema.parse({
        contactEmail: 'enquiries@notalawfirm.example',
        website: 'not a website',
      }),
    ).toThrow();
    const depWarnings = collectConfigDeprecationWarnings({
      branding: {
        contactEmail: 'legacy@notalawfirm.example',
        website: 'www.notalawfirm.example',
      },
    });
    expect(depWarnings).toHaveLength(2);

    expect(() =>
      validateMigrationCatalogueOrder(CORE_TENANT_MIGRATIONS),
    ).not.toThrow();
    expect(() =>
      validateMigrationCatalogueOrder([
        {
          ...KEY_DATES_MIGRATION_0003,
          version: '0004',
          dependsOn: ['0003'],
        },
        KEY_DATES_MIGRATION_0003,
      ]),
    ).toThrow(/MIGRATION_CATALOGUE_ORDER_ERROR/);

    const syncCtx = resolveTenantFromVerifiedToken({
      verifiedToken: tenantAToken,
      hostingMode: 'multi_tenant',
      environment: 'dev',
      correlationId: 'corr-mig-order-001',
    });
    const migRunner = new TenantMigrationRunner();
    await migRunner.applyUp(syncCtx, CORE_TENANT_MIGRATIONS);
    await expect(
      migRunner.rollbackVersion(syncCtx, '0003', [
        DOCUMENT_GENERATION_MIGRATION_0001,
        DOCUMENT_STORE_INTEGRATION_MIGRATION_0002,
        KEY_DATES_MIGRATION_0003,
      ]),
    ).rejects.toThrow(/MIGRATION_ROLLBACK_ORDER_ERROR/);
  });

  it('R162: conflict search returns a redacted match on restricted matters and saveMatterRecord refuses submit_cleared', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const carys = store.people.find((p) => p.id === 'P-000001')!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== carys.id &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const staffClient = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== carys.id &&
          p.id !== feeEarner.id &&
          Boolean(p.employment),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3600_000).toISOString();

      const carysCookie = createSignedEntraSessionCookie({
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        oid: carys.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: carys.id,
        email: carys.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: 'Carys Hughes',
        entraRoles: ['partner', 'managing_partner', 'admin'],
        mappedRoles: ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const carysSession = {
        personId: carys.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['partner', 'managing_partner', 'admin'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(carysCookie)!,
      };

      const feCookie = createSignedEntraSessionCookie({
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        oid: feeEarner.entraObjectId ?? '00000000-0000-4000-8000-000000000004',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: feeEarner.id,
        email: feeEarner.emails[0]?.address ?? 'fe@notalawfirm.example',
        displayName: `${feeEarner.firstName} ${feeEarner.surname}`,
        entraRoles: ['fee_earner'],
        mappedRoles: ['fee_earner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const feSession = {
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['fee_earner'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(feCookie)!,
      };

      const { id: _omittedId, ...rawMatterTemplate } = baseMatter;
      void _omittedId;
      const matterTemplate = {
        ...rawMatterTemplate,
        engagementLetterStatus: 'Sent' as const,
        engagementLetterSignedAt: null,
        conflictCheckRecord: rawMatterTemplate.conflictCheckRecord ?? {
          status: 'Cleared' as const,
          outcomeLabel: 'Cleared by fee earner' as const,
          declarationConfirmed: true,
          reviewerMessage: '',
          lastRunAtDisplay: '19 Nov 2026',
          lastRunById: carys.id,
          lastRunByName: 'Carys Hughes',
          submittedAtDisplay: '19 Nov 2026',
          submittedById: carys.id,
          submittedByName: 'Carys Hughes',
          approvedAtDisplay: null,
          approvedById: null,
          approvedByName: null,
          parties: [],
          matches: [],
          comments: [],
          runs: [],
        },
      };

      // Carys opens a restricted staff matter where staffClient is the client and feeEarner is NOT a participant
      const staffRes = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            title: 'R162 Confidential Staff Matter',
            clientId: staffClient.id,
            responsiblePartnerId: carys.id,
            supervisingPartnerId: carys.id,
            leadFeeEarnerId: carys.id,
            teamMemberIds: [carys.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
          },
          { byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      const restrictedMatter = staffRes.matter!;
      expect(restrictedMatter.isStaffMatter).toBe(true);
      expect(restrictedMatter.restrictedAccessUserIds).not.toContain(
        feeEarner.id,
      );
      const restrictedPartyName = `${staffClient.firstName} ${staffClient.surname}`;

      // P-000004 (fee earner without access to restrictedMatter) runs conflict search against staffClient
      const searchResult = await runWithActiveActorSession(feSession, async () =>
        runMatterConflictSearchRecord(
          {
            parties: [
              {
                id: 'mp-r162-1',
                name: restrictedPartyName,
                entityType: 'person',
                role: 'Opponent',
                linkedRecordId: staffClient.id,
              },
            ],
            previousMatches: [],
          },
          feeEarner.id,
        ),
      );
      expect(searchResult.errors).toBeUndefined();
      const redactedMatches = searchResult.matches.filter(
        (m) => m.restricted === true,
      );
      expect(redactedMatches.length).toBeGreaterThan(0);
      for (const match of redactedMatches) {
        expect(match.matchedRecordName).toBe('Match on a restricted matter');
        expect(match.whereFound).toBe('Restricted matter: refer to Risk');
        expect(match.disposition).toBe('potential_conflict');
        expect(JSON.stringify(match)).not.toContain(restrictedMatter.matterNumber);
        expect(JSON.stringify(match)).not.toContain(restrictedMatter.title);
        expect(JSON.stringify(match)).not.toContain('Rhian Morgan');
      }

      // Calling saveMatterRecord with saveMode: 'submit_cleared' and forged disposition: 'not_the_same' is rejected
      const clearedAttempt = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            title: 'Attempted Cleared Save On Restricted Hit',
            leadFeeEarnerId: feeEarner.id,
            teamMemberIds: [feeEarner.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            parties: [
              {
                id: 'mp-r162-1',
                name: restrictedPartyName,
                role: 'Opponent',
                linkedRecordId: staffClient.id,
              },
            ],
            conflictCheckRecord: {
              status: 'Cleared',
              outcomeLabel: 'Cleared by fee earner',
              declarationConfirmed: true,
              reviewerMessage: 'Attempted self-clearance of restricted match',
              lastRunAtDisplay: '15 Aug 2026',
              lastRunById: feeEarner.id,
              lastRunByName: `${feeEarner.firstName} ${feeEarner.surname}`,
              parties: [],
              matches: redactedMatches.map((m) => ({
                ...m,
                disposition: 'not_the_same',
                note: 'Attempted bypass by non-privileged user',
              })),
              runs: [],
              comments: [],
            },
          },
          { byId: feeEarner.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(clearedAttempt.matter).toBeNull();
      expect(clearedAttempt.errors?.conflict).toMatch(
        /must be referred to Risk/i,
      );

      // Calling saveMatterRecord with saveMode: 'submit_referred' succeeds and refers the matter to Risk
      const referredAttempt = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            title: 'Referred Save On Restricted Hit',
            leadFeeEarnerId: feeEarner.id,
            teamMemberIds: [feeEarner.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            parties: [
              {
                id: 'mp-r162-1',
                name: restrictedPartyName,
                role: 'Opponent',
                linkedRecordId: staffClient.id,
              },
            ],
            conflictCheckRecord: {
              status: 'Referred',
              outcomeLabel: 'Referred to risk for review',
              declarationConfirmed: true,
              reviewerMessage: 'Referring restricted match to Risk',
              lastRunAtDisplay: '15 Aug 2026',
              lastRunById: feeEarner.id,
              lastRunByName: `${feeEarner.firstName} ${feeEarner.surname}`,
              parties: [],
              matches: searchResult.matches,
              runs: [],
              comments: [],
            },
          },
          { byId: feeEarner.id, saveMode: 'submit_referred' },
        ),
      );
      expect(referredAttempt.matter).not.toBeNull();
      expect(referredAttempt.errors).toBeUndefined();

      // Risk & Compliance (Carys) approves the referred conflict check; server records approvedRestrictedMatchIds
      const referredMatter = referredAttempt.matter!;
      const riskApproveRes = await runWithActiveActorSession(carysSession, async () =>
        updateMatterConflictRecord(
          referredMatter.id,
          {
            ...referredMatter.conflictCheckRecord!,
            status: 'Approved',
            outcomeLabel: 'Approved by Risk & Compliance',
          },
          carys.id,
        ),
      );
      expect(riskApproveRes.errors).toBeUndefined();
      expect(
        riskApproveRes.matter?.conflictCheckRecord?.approvedRestrictedMatchIds?.length,
      ).toBeGreaterThan(0);

      // Now create a SECOND restricted staff matter for a different employee
      const secondStaffClient = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== carys.id &&
          p.id !== feeEarner.id &&
          p.id !== staffClient.id &&
          Boolean(p.employment),
      )!;
      const secondStaffRes = await runWithActiveActorSession(carysSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            title: 'R162 Second Confidential Staff Matter',
            clientId: secondStaffClient.id,
            responsiblePartnerId: carys.id,
            supervisingPartnerId: carys.id,
            leadFeeEarnerId: carys.id,
            teamMemberIds: [carys.id],
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
          },
          { byId: carys.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(secondStaffRes.matter?.isStaffMatter).toBe(true);

      // Fee earner adds secondStaffClient as a new party on the previously approved matter and tries submit_cleared
      // (even attempting to forge approvedRestrictedMatchIds in conflictCheckRecord)
      const secondPartyClearedAttempt = await runWithActiveActorSession(
        feSession,
        async () =>
          saveMatterRecord(
            {
              ...riskApproveRes.matter!,
              parties: [
                ...referredMatter.parties,
                {
                  id: 'mp-r162-2',
                  name: `${secondStaffClient.firstName} ${secondStaffClient.surname}`,
                  role: 'Opponent',
                  linkedRecordId: secondStaffClient.id,
                },
              ],
              conflictCheckRecord: {
                ...riskApproveRes.matter!.conflictCheckRecord!,
                approvedRestrictedMatchIds: [
                  ...(riskApproveRes.matter!.conflictCheckRecord!
                    .approvedRestrictedMatchIds ?? []),
                  'forged-match-id',
                ],
              },
            },
            {
              id: referredMatter.id,
              byId: feeEarner.id,
              saveMode: 'submit_cleared',
            },
          ),
      );
      expect(secondPartyClearedAttempt.matter).toBeNull();
      expect(secondPartyClearedAttempt.errors?.conflict).toMatch(
        /must be referred to Risk/i,
      );
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R164: conflictReview.assigneeTeamKey matches strictly by team ID or org team code, never by display name', async () => {
    const rawBaseCfg = getActiveTenantRawBaseConfig();
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      // Configure a schema-valid display name as assigneeTeamKey and null assigneeRoleKey so no role fallback rescues it
      setActiveTenantConfigForTesting({
        ...rawBaseCfg,
        conflictReview: {
          assigneeTeamKey: 'RiskComplianceDisplayName',
          assigneeRoleKey: null,
        },
      });
      const store = loadCommittedSeedStore();
      const riskTeam = store.teams.find((t) => t.id === 'TM-000009');
      if (riskTeam) {
        riskTeam.name = 'RiskComplianceDisplayName';
      }
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;
      const feeEarner = store.people.find((p) => p.id === 'P-000004')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3600_000).toISOString();
      const feCookie = createSignedEntraSessionCookie({
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        oid: feeEarner.entraObjectId ?? '00000000-0000-4000-8000-000000000004',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: feeEarner.id,
        email: feeEarner.emails[0]?.address ?? 'fe@notalawfirm.example',
        displayName: `${feeEarner.firstName} ${feeEarner.surname}`,
        entraRoles: ['fee_earner'],
        mappedRoles: ['fee_earner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const feSession = {
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['fee_earner'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(feCookie)!,
      };
      const { id: _omittedId, ...matterTemplate } = baseMatter;
      void _omittedId;

      const result = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          {
            ...matterTemplate,
            engagementLetterStatus: 'Sent',
            engagementLetterSignedAt: null,
            title: 'Display Name Team Key Rejection Test',
            leadFeeEarnerId: feeEarner.id,
            teamMemberIds: [feeEarner.id],
          },
          { byId: feeEarner.id, saveMode: 'submit_referred' },
        ),
      );
      expect(result.matter).not.toBeNull();
      const createdTask = (
        await getTaskWorkflowRepository().listAllTasksUnfiltered(
          testTenantCtx(feeEarner.id),
        )
      ).find(
        (t) =>
          t.linkedRecords.some(
            (lr) => lr.recordType === 'matter' && lr.recordId === result.matter!.id,
          ) && t.title.includes('Display Name Team Key Rejection Test'),
      );
      expect(createdTask).toBeDefined();
      // Display name 'RiskComplianceDisplayName' must NOT match TM-000009; unassigned rather than matched by label
      expect(createdTask?.assignedTeamId).toBeNull();
      expect(createdTask?.assignedPersonId).toBeNull();
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R165: deprecated branding.contactEmail and branding.website accept legacy unvalidated strings with a deprecation warning', () => {
    const rawBaseCfg = getActiveTenantRawBaseConfig();
    const legacyConfig = {
      ...rawBaseCfg,
      branding: {
        ...(rawBaseCfg.branding as Record<string, unknown>),
        contactEmail: 'Legacy Desk <enquiries@legacy.local>',
        website: 'http://intranet/firm-portal',
      },
    };
    const parsed = loadAndValidateTenantConfig(legacyConfig);
    expect(parsed.branding.contactEmail).toBe(
      'Legacy Desk <enquiries@legacy.local>',
    );
    expect(parsed.branding.website).toBe('http://intranet/firm-portal');
    const warnings = collectConfigDeprecationWarnings(legacyConfig);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('branding.contactEmail');
    expect(warnings[1]).toContain('branding.website');
  });

  it('R166: getDefaultTenantRbacConfig rejects mismatched tenantId with TENANT_MISMATCH', () => {
    expect(() => getDefaultTenantRbacConfig('other-tenant')).toThrow(
      /TENANT_MISMATCH/,
    );
  });

  it('R167: billing and credit-control actions leave unassigned when matter has no leadFeeEarnerId or responsiblePartnerId, and getStore does not overwrite firm when demo mode is off', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const prevDemoMode = process.env.ONESQUARED_DEMO_MODE;
    try {
      const store = loadCommittedSeedStore();
      const targetMatter = store.matters.find((m) => m.id === 'M-000013')!;
      targetMatter.leadFeeEarnerId = null;
      targetMatter.responsiblePartnerId = null;
      targetMatter.supervisingPartnerId = null;
      await getMatterRepository().putMatter(
        testTenantCtx('P-000001'),
        targetMatter,
        { expectedRowVersion: null },
      );

      const billRes = await runAsTestActor('P-000001', () =>
        requestMatterBill(targetMatter.matterNumber, 'P-000001'),
      );
      expect(isActionDenied(billRes)).toBe(false);
      if (!isActionDenied(billRes)) {
        expect(billRes.ok).toBe(true);
        const billingTask = await getTaskWorkflowRepository().getTaskById(
          testTenantCtx('P-000001'),
          billRes.taskId!,
          { includeRestricted: true },
        );
        expect(billingTask).toBeDefined();
        expect(billingTask?.assignedPersonId).toBeNull();
      }

      const writeOffRes = await runAsTestActor('P-000001', () =>
        flagMatterWriteOff(targetMatter.matterNumber, 1500, 'P-000001'),
      );
      expect(isActionDenied(writeOffRes)).toBe(false);
      if (!isActionDenied(writeOffRes)) {
        expect(writeOffRes.ok).toBe(true);
        const signOff = await getTaskWorkflowRepository().getSignOffById(
          testTenantCtx('P-000001'),
          writeOffRes.signOffId!,
          { includeRestricted: true },
        );
        expect(signOff).toBeDefined();
        expect(signOff?.assignedPartnerId).toBeNull();
      }

      const ccRes = await runAsTestActor('P-000001', () =>
        recordInvoiceCreditControlAction(
          {
            invoiceNumber: 'PV/2026/0040',
            matterCode: targetMatter.matterNumber,
            clientCode: 'HAR001',
            actionType: 'escalate',
            note: 'Escalating overdue invoice without fallback partner ID',
          },
          'P-000001',
        ),
      );
      expect(isActionDenied(ccRes)).toBe(false);
      if (!isActionDenied(ccRes)) {
        expect(ccRes.ok).toBe(true);
        const ccTask = await getTaskWorkflowRepository().getTaskById(
          testTenantCtx('P-000001'),
          ccRes.taskId!,
          { includeRestricted: true },
        );
        expect(ccTask).toBeDefined();
        expect(ccTask?.assignedPersonId).toBeNull();
      }

      // Verify firm profile in PostgreSQL is not overwritten with demo FIRM when demo mode is disabled
      await getCatalogueRepository().putFirmProfile(testTenantCtx('P-000001'), {
        firmId: store.firmId,
        isCleanDeployment: false,
        firm: {
          ...store.firm,
          name: 'Custom Non-Demo Firm Name LLP',
        },
      });
      process.env.ONESQUARED_DEMO_MODE = 'false';
      const reloadedProfile = await getCatalogueRepository().getFirmProfile(
        testTenantCtx('P-000001'),
      );
      expect(reloadedProfile?.firm.name).toBe('Custom Non-Demo Firm Name LLP');
    } finally {
      if (prevDemoMode === undefined) {
        delete process.env.ONESQUARED_DEMO_MODE;
      } else {
        process.env.ONESQUARED_DEMO_MODE = prevDemoMode;
      }
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R168: buildDefaultOrgStructure requires options.legalName and derives entity codes from shortCode or cleaned legalName', async () => {
    expect(() => buildDefaultOrgStructure({ legalName: '   ' })).toThrow(
      /ORG_STRUCTURE_CONFIG_ERROR/,
    );

    const fromName = buildDefaultOrgStructure({
      legalName: 'Acme Legal LLP',
    });
    expect(fromName.legalEntities[0]?.name).toBe('Acme Legal LLP');
    expect(fromName.legalEntities[0]?.code).toBe('ACMELLP');
    expect(fromName.legalEntities[1]?.name).toBe('Acme Legal Services Ltd');
    expect(fromName.legalEntities[1]?.code).toBe('ACMESRV');

    const fromShortCode = buildDefaultOrgStructure({
      legalName: 'Acme Legal LLP',
      shortCode: 'ACM',
    });
    expect(fromShortCode.legalEntities[0]?.code).toBe('ACMLLP');
    expect(fromShortCode.legalEntities[1]?.code).toBe('ACMSRV');

    const store = loadCommittedSeedStore();
    const matterForm = await runAsTestActor('P-000001', () =>
      loadMatterFormPageData('P-000001', {}),
    );
    expect(matterForm?.suggestedMatterGovernanceAssignees).toBeDefined();
    expect(
      matterForm?.suggestedMatterGovernanceAssignees.riskReviewerId,
    ).toBeTruthy();
    expect(
      matterForm?.suggestedMatterGovernanceAssignees.practiceManagerId,
    ).toBeTruthy();

    const defaultEmp = createDefaultEmploymentRecord({
      person: { id: 'P-TEST-168', firstName: 'Test', surname: 'Employee' },
      allPeople: store.people,
      byId: 'P-000001',
      primaryDomain: 'notalawfirm.example',
    });
    expect(defaultEmp.departmentId).toBeTruthy();
    const migrated = migrateEmployeesToEmploymentRecords(
      store.people.slice(0, 2),
      store.values,
      undefined,
      [],
      'notalawfirm.example',
    );
    expect(migrated.people).toHaveLength(2);
  });

  it('R169: saveMatterRecord strips server-owned fieldValues, ignores caller conflictClearedById, preserves matterOpeningSnapshot on open matters, requires signOffMatterCostsRecord (matter:costs:sign_off), and resets sign-off if feeEstimateGbp changes', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const r169AuditMark = await markAuditPosition();
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== partner.id &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000011')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3600_000).toISOString();

      const feCookie = createSignedEntraSessionCookie({
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        oid: feeEarner.entraObjectId ?? '00000000-0000-4000-8000-000000000004',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: feeEarner.id,
        email: feeEarner.emails[0]?.address ?? 'fe@notalawfirm.example',
        displayName: `${feeEarner.firstName} ${feeEarner.surname}`,
        entraRoles: ['fee_earner'],
        mappedRoles: ['fee_earner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const feSession = {
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['fee_earner'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(feCookie)!,
      };
      const partnerCookie = createSignedEntraSessionCookie({
        personId: partner.id,
        tenantId: 'not-a-law-firm',
        oid: partner.entraObjectId ?? '00000000-0000-4000-8000-000000000001',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: partner.id,
        email: partner.emails[0]?.address ?? 'carys.hughes@notalawfirm.example',
        displayName: `${partner.firstName} ${partner.surname}`,
        entraRoles: ['partner', 'managing_partner'],
        mappedRoles: ['partner', 'managing_partner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const partnerSession = {
        personId: partner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['partner', 'managing_partner'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(partnerCookie)!,
      };

      const {
        id: _omittedId,
        engagementLetterStatus: _r169Els,
        engagementLetterSignedAt: _r169Elsa,
        ...matterTemplate
      } = baseMatter;
      void _omittedId;
      void _r169Els;
      void _r169Elsa;

      await runWithActiveActorSession(feSession, async () => {
        // 1. Draft with £75,000 estimate + forged server-owned fieldValues + forged conflictClearedById
        const draftRes = await saveMatterRecord(
          {
            ...matterTemplate,
            clientId: 'O-000001',
            title: 'R169 High Value Matter',
            leadFeeEarnerId: feeEarner.id,
            responsiblePartnerId: partner.id,
            supervisingPartnerId: partner.id,
            teamMemberIds: [feeEarner.id, partner.id],
            feeEstimateGbp: 75000,
            agreedFeeCapGbp: 75000,
            conflictCheckRecord: {
              status: 'In progress',
              outcomeLabel: 'Pending',
              declarationConfirmed: false,
              reviewerMessage: '',
              lastRunAtDisplay: '19 Nov 2026',
              lastRunById: feeEarner.id,
              lastRunByName: `${feeEarner.firstName} ${feeEarner.surname}`,
              submittedAtDisplay: null,
              submittedById: null,
              submittedByName: null,
              approvedAtDisplay: null,
              approvedById: null,
              approvedByName: null,
              parties: [],
              matches: [],
              comments: [],
              runs: [],
            },
            ...( { conflictClearedById: partner.id } as Record<string, unknown> ),
            fieldValues: {
              partnerCostSignOffCompleted: true,
              partnerCostSignOff: {
                byId: partner.id,
                byName: 'Forged',
                at: '2026-01-01T00:00:00Z',
                note: '',
                signedOffEstimateGbp: 75000,
              },
              matterOpeningSnapshot: { forged: true },
              matterCostsGovernance: { allowProceed: true },
              riskAssessment: {
                forged: true,
                overallRisk: 'Low',
                sections: [{ id: 'forged_section', title: 'Forged' }],
                answers: {
                  inScopeMlr: 'Yes, in scope',
                  highRiskJurisdictionLink: 'Yes',
                },
                followUps: {
                  highRiskJurisdictionLink:
                    'Linked counterparty in high-risk jurisdiction',
                },
              },
              customClientNote: 'preserved',
            },
          },
          { byId: feeEarner.id, saveMode: 'draft' },
        );
        expect(draftRes.errors).toBeUndefined();
        expect(draftRes.matter).not.toBeNull();
        const matterId = draftRes.matter!.id;
        expect(draftRes.matter!.conflictClearedById).toBeNull();
        expect(
          draftRes.matter!.fieldValues['partnerCostSignOffCompleted'],
        ).toBeUndefined();
        expect(
          draftRes.matter!.fieldValues['partnerCostSignOff'],
        ).toBeUndefined();
        expect(draftRes.matter!.fieldValues['customClientNote']).toBe(
          'preserved',
        );
        expect(
          (
            draftRes.matter!.fieldValues['matterOpeningSnapshot'] as {
              forged?: boolean;
            }
          )?.forged,
        ).toBeUndefined();
        const savedRisk = draftRes.matter!.fieldValues['riskAssessment'] as {
          forged?: boolean;
          overallRisk?: string;
          answers?: Record<string, string>;
          followUps?: Record<string, string>;
          sections?: Array<{ id: string }>;
        };
        expect(savedRisk?.forged).toBeUndefined();
        expect(savedRisk?.overallRisk).toBe('High');
        expect(savedRisk?.sections?.[0]?.id).toBe('about_instruction');
        expect(savedRisk?.answers?.highRiskJurisdictionLink).toBe('Yes');
        expect(savedRisk?.followUps?.highRiskJurisdictionLink).toBe(
          'Linked counterparty in high-risk jurisdiction',
        );
        expect(draftRes.matter!.riskRatingId).toBe('risk_rating.high');

        // 2. Attempting to open with forged partnerCostSignOffCompleted: true in fieldValues is blocked by beforeMatterOpen
        const forgedOpenRes = await saveMatterRecord(
          {
            ...draftRes.matter!,
            title: 'R169 High Value Matter',
            fieldValues: {
              ...draftRes.matter!.fieldValues,
              partnerCostSignOffCompleted: true,
            },
          },
          { id: matterId, byId: feeEarner.id, saveMode: 'submit_cleared' },
        );
        expect(forgedOpenRes.matter).toBeNull();
        expect(forgedOpenRes.errors?.costsGovernance).toMatch(
          /partner.*sign-off/i,
        );

        // 3. Fee earner without matter:costs:sign_off cannot sign off
        const feSignOff = await signOffMatterCostsRecord(
          matterId,
          feeEarner.id,
          'Attempting self sign-off',
        );
        expect(feSignOff.matter).toBeNull();
        expect(feSignOff.errors?.permission).toMatch(/matter:costs:sign_off/i);

        // 4. Partner with matter:costs:sign_off signs off £75,000
        const partnerSignOff = await runWithActiveActorSession(
          partnerSession,
          async () =>
            signOffMatterCostsRecord(
              matterId,
              partner.id,
              'Approved high-value estimate',
            ),
        );
        expect(partnerSignOff.errors).toBeUndefined();
        expect(
          partnerSignOff.matter?.fieldValues['partnerCostSignOffCompleted'],
        ).toBe(true);

        // 5. If fee earner raises feeEstimateGbp to £90,000 after sign-off, sign-off resets and opening is blocked
        const raisedOpenRes = await saveMatterRecord(
          {
            ...partnerSignOff.matter!,
            title: 'R169 High Value Matter',
            feeEstimateGbp: 90000,
            agreedFeeCapGbp: 90000,
          },
          { id: matterId, byId: feeEarner.id, saveMode: 'submit_cleared' },
        );
        expect(raisedOpenRes.matter).toBeNull();
        expect(raisedOpenRes.errors?.costsGovernance).toMatch(
          /partner.*sign-off/i,
        );

        // 6. Opening at the signed-off £75,000 estimate succeeds (and completes High-risk opening sign-off) and preserves matterOpeningSnapshot on subsequent edits
        const validOpenRes = await saveMatterRecord(
          {
            ...partnerSignOff.matter!,
            title: 'R169 High Value Matter',
            feeEstimateGbp: 75000,
            agreedFeeCapGbp: 75000,
            ...( { conflictClearedById: partner.id } as Record<string, unknown> ),
          },
          { id: matterId, byId: feeEarner.id, saveMode: 'submit_cleared' },
        );
        expect(validOpenRes.errors).toBeUndefined();
        expect(validOpenRes.matter?.conflictClearedById).toBeNull();
        expect(
          (await auditEntriesForRecord('matter', matterId, r169AuditMark)).some(
            (a) =>
              a.recordId === matterId && a.field === 'Partner cost sign-off',
          ),
        ).toBe(true);
        const hroRecords = await getRegisterRepository().listVisibleRegisterRecords(
          testTenantCtx(partner.id),
          partner.id,
          {
            registerTypeKey: 'high_risk_opening',
            matterId,
            hasRestrictedMatterAccess: true,
          },
        );
        const hroRecord = hroRecords.find((r) => r.status === 'pending_partner')!;
        expect(hroRecord).toBeDefined();
        const riskOfficer = store.people.find(
          (p) =>
            p.isEmployee &&
            p.id !== partner.id &&
            (p.roles ?? []).includes('risk_compliance'),
        )!;
        const independentPartner = store.people.find(
          (p) =>
            p.isEmployee &&
            p.id !== partner.id &&
            p.id !== feeEarner.id &&
            p.id !== riskOfficer.id &&
            ((p.roles ?? []).includes('partner') ||
              (p.roles ?? []).includes('managing_partner')),
        )!;
        expect(independentPartner).toBeDefined();
        // R763: High-risk Corporate matter elevates O-000001 derived CDD tier to high -> upgrade & complete High CDD before compliance_approve opens the matter.
        await runWithActiveActorSession(partnerSession, async () => {
          const o1Cdd = await startOrLoadClientCddRecord(
            {
              subjectType: 'organisation',
              subjectId: 'O-000001',
              upgradeToHighRisk: true,
              reason: 'R169 high-risk opening requires High CDD',
            },
            partner.id,
          );
          expect(o1Cdd.ok).toBe(true);
          if (o1Cdd.ok && o1Cdd.summary.record) {
            for (const item of o1Cdd.summary.checklistItems) {
              if (item.status !== 'recorded') {
                await recordCddChecklistItemRecord(
                  {
                    recordId: o1Cdd.summary.record.id,
                    itemKey: item.itemKey,
                    status: 'recorded',
                    note: 'R169 verified',
                  },
                  partner.id,
                );
              }
            }
            const comp = await completeClientCddRecord(
              { recordId: o1Cdd.summary.record.id },
              partner.id,
            );
            expect(comp.ok).toBe(true);
          }
        });
        const partnerApproveHro = await runAsTestActor(
          independentPartner.id,
          () =>
            transitionRegisterRecordService(
              {
                recordId: hroRecord.id,
                transitionKey: 'partner_approve',
                expectedRowVersion: hroRecord.rowVersion,
              },
              independentPartner.id,
            ),
          { roles: ['partner'], mfaVerified: true },
        );
        expect(partnerApproveHro.ok).toBe(true);
        const rcApproveHro = await runAsTestActor(
          riskOfficer.id,
          () =>
            transitionRegisterRecordService(
              {
                recordId: hroRecord.id,
                transitionKey: 'compliance_approve',
                expectedRowVersion: partnerApproveHro.ok
                  ? partnerApproveHro.record.rowVersion
                  : undefined,
              },
              riskOfficer.id,
            ),
          { roles: ['risk_compliance'], mfaVerified: true },
        );
        expect(rcApproveHro.ok).toBe(true);
        const openedMatterAfterHro = (await getMatterRepository().getMatterById<import('@/domain/types').Matter>(
          testTenantCtx(partner.id),
          matterId,
        ))!;
        const capturedAt = (
          openedMatterAfterHro.fieldValues['matterOpeningSnapshot'] as {
            capturedAt?: string;
          }
        )?.capturedAt;
        expect(capturedAt).toBeTruthy();

        const editOpenMatterRes = await saveMatterRecord(
          {
            ...openedMatterAfterHro,
            title: 'R169 High Value Matter (Updated Title)',
            fieldValues: {
              ...openedMatterAfterHro.fieldValues,
              matterOpeningSnapshot: { forgedOverwrite: true },
            },
          },
          { id: matterId, byId: feeEarner.id, saveMode: 'submit_cleared' },
        );
        expect(editOpenMatterRes.errors).toBeUndefined();
        expect(
          (
            editOpenMatterRes.matter?.fieldValues['matterOpeningSnapshot'] as {
              capturedAt?: string;
              forgedOverwrite?: boolean;
            }
          )?.capturedAt,
        ).toBe(capturedAt);
        expect(
          (
            editOpenMatterRes.matter?.fieldValues['matterOpeningSnapshot'] as {
              forgedOverwrite?: boolean;
            }
          )?.forgedOverwrite,
        ).toBeUndefined();
      });
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R170: searchMatterConflicts redacts matches on restricted enquiries (converted to a staff matter or another user personal Draft)', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== partner.id &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;
      const partnerCtx = testTenantCtx(partner.id);
      const baseEnquiry = (
        await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(partnerCtx)
      )[0]!;

      // Create a restricted staff matter invisible to feeEarner
      const r170StaffMatter = {
        ...structuredClone(baseMatter),
        id: 'M-R170-STAFF',
        matterNumber: 'STF999-0001',
        title: 'Confidential Staff Matter',
        isStaffMatter: true,
        restrictedAccessUserIds: [partner.id],
        responsiblePartnerId: partner.id,
        supervisingPartnerId: partner.id,
        leadFeeEarnerId: partner.id,
        teamMemberIds: [partner.id],
      };
      await getMatterRepository().putMatter(
        partnerCtx,
        r170StaffMatter,
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [partner.id] },
      );

      // Create an enquiry converted into that restricted staff matter and a personal Draft enquiry belonging to partner
      await getIntakeQuoteRepository().putEnquiries(partnerCtx, [
        {
          ...structuredClone(baseEnquiry),
          id: 'ENQ-R170-STAFF',
          reference: 'ENQ-R170-STAFF',
          status: 'Converted',
          firstName: 'Private',
          lastName: 'StaffCaller',
          callingOnBehalfOf: 'SecretStaffOrg LLP',
          otherPartiesNamed: 'HiddenEnquiryOpponent Ltd',
          summary: 'Confidential disciplinary advice',
          convertedMatterId: 'M-R170-STAFF',
          createdById: partner.id,
          createdAt: new Date().toISOString(),
          takenById: partner.id,
        },
        {
          ...structuredClone(baseEnquiry),
          id: 'ENQ-R170-DRAFT',
          reference: 'ENQ-R170-DRAFT',
          status: 'Draft',
          firstName: 'DraftOnly',
          lastName: 'PrivateEnquirer',
          summary: 'Unpublished personal draft enquiry',
          convertedMatterId: null,
          createdById: partner.id,
          createdAt: new Date().toISOString(),
          takenById: partner.id,
        },
      ]);

      const res = await runAsTestActor(feeEarner.id, () =>
        runMatterConflictSearchRecord(
          {
            currentMatterId: null,
            parties: [
              {
                id: 'pty-r170-1',
                name: 'Private StaffCaller',
                entityType: 'person',
                role: 'Opponent',
                linkedRecordId: null,
              },
              {
                id: 'pty-r170-2',
                name: 'DraftOnly PrivateEnquirer',
                entityType: 'person',
                role: 'Opponent',
                linkedRecordId: null,
              },
            ],
          },
          feeEarner.id,
        ),
      );

      expect(res.errors).toBeUndefined();
      const restrictedMatches = res.matches.filter((m) => m.restricted);
      expect(restrictedMatches.length).toBe(2);
      for (const rm of restrictedMatches) {
        expect(rm.matchedRecordName).toBe('Match on a restricted enquiry');
        expect(rm.whereFound).toBe('Restricted enquiry: refer to Risk');
        expect(rm.matterNumber).toBeNull();
        expect(rm.responsiblePartnerName).toBe('');
        expect(rm.disposition).toBe('potential_conflict');
      }
      const serialized = JSON.stringify(res.matches);
      expect(serialized).not.toContain('ENQ-R170-STAFF');
      expect(serialized).not.toContain('Confidential disciplinary advice');
      expect(serialized).not.toContain('ENQ-R170-DRAFT');
      expect(serialized).not.toContain('Unpublished personal draft enquiry');
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R172: runMatterConflictSearchRecord logs count-only restricted conflict match audit entries and structured logs with no party or record names', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== partner.id &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const partnerCtx = testTenantCtx(partner.id);
      const baseEnquiry = (
        await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(partnerCtx)
      )[0]!;

      await getIntakeQuoteRepository().putEnquiry(partnerCtx, {
        ...structuredClone(baseEnquiry),
        id: 'ENQ-R172-DRAFT',
        reference: 'ENQ-R172-DRAFT',
        status: 'Draft',
        firstName: 'SecretDraft',
        lastName: 'CallerName',
        summary: 'Sensitive draft enquiry summary',
        convertedMatterId: null,
        createdById: partner.id,
        createdAt: new Date().toISOString(),
        takenById: partner.id,
      });

      const r172AuditMark = await markAuditPosition();
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        // 1. Unsaved matter (currentMatterId: null) writes the structured log only, not store.audit
        const unsavedRes = await runAsTestActor(feeEarner.id, () =>
          runMatterConflictSearchRecord(
            {
              currentMatterId: null,
              parties: [
                {
                  id: 'pty-r172-1',
                  name: 'SecretDraft CallerName',
                  entityType: 'person',
                  role: 'Opponent',
                  linkedRecordId: null,
                },
              ],
            },
            feeEarner.id,
          ),
        );
        expect(unsavedRes.errors).toBeUndefined();
        expect(unsavedRes.matches.some((m) => m.restricted)).toBe(true);
        expect(await auditEntriesSince(r172AuditMark)).toHaveLength(0);

        // 2. Saved matter (currentMatterId: 'M-000001') writes both the count-only audit entry and structured log
        const res = await runAsTestActor(feeEarner.id, () =>
          runMatterConflictSearchRecord(
            {
              currentMatterId: 'M-000001',
              parties: [
                {
                  id: 'pty-r172-1',
                  name: 'SecretDraft CallerName',
                  entityType: 'person',
                  role: 'Opponent',
                  linkedRecordId: null,
                },
              ],
            },
            feeEarner.id,
          ),
        );
        expect(res.errors).toBeUndefined();
        expect(res.matches.some((m) => m.restricted)).toBe(true);

        const r172NewAudit = await auditEntriesSince(r172AuditMark);
        expect(r172NewAudit).toHaveLength(1);
        const latestAudit = r172NewAudit[0]!;
        expect(latestAudit.recordId).toBe('M-000001');
        expect(latestAudit.field).toBe('Conflict check restricted match');
        expect(latestAudit.newValue).toContain('Restricted conflict match count: 1');
        expect(latestAudit.newValue).not.toContain('SecretDraft CallerName');
        expect(latestAudit.newValue).not.toContain('ENQ-R172-DRAFT');

        const logCall = infoSpy.mock.calls.find((call) =>
          String(call[0]).includes('conflict_search_restricted_match'),
        );
        expect(logCall).toBeDefined();
        const logJson = String(logCall![0]);
        expect(logJson).not.toContain('SecretDraft CallerName');
        expect(logJson).not.toContain('ENQ-R172-DRAFT');
        const parsedLog = JSON.parse(logJson);
        expect(parsedLog.restrictedCount).toBe(1);
        expect(parsedLog.partiesCount).toBe(1);
      } finally {
        infoSpy.mockRestore();
      }
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R173: saveMatterRecord runs beforeMatterOpen on every non-draft save until the matter has opened, and updateMatterConflictRecord keeps referred matters Prospective until partner cost sign-off', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const riskOfficer = store.people.find((p) =>
        (p.roles ?? []).includes('risk_compliance'),
      )!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== partner.id &&
          p.id !== riskOfficer.id &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;
      const prospectiveStatusId =
        store.values.find(
          (v) =>
            v.listKey === 'matter_status' &&
            v.label === 'Prospective / Enquiry',
        )?.id ?? 'matter_status.prospective_enquiry';
      const activeStatusId =
        store.values.find(
          (v) => v.listKey === 'matter_status' && v.label === 'Active',
        )?.id ?? 'matter_status.active';

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const makeActorSession = (
        person: typeof partner,
        roles: string[],
        fallbackEmail: string,
      ) => {
        const cookie = createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid: person.entraObjectId ?? `00000000-0000-4000-8000-${person.id.replace(/\D/g, '').padStart(12, '0')}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: person.id,
          email: person.emails[0]?.address ?? fallbackEmail,
          displayName: `${person.firstName} ${person.surname}`,
          entraRoles: roles,
          mappedRoles: roles,
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        });
        return {
          personId: person.id,
          tenantId: 'not-a-law-firm',
          tokenRoles: roles,
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: verifySignedEntraSessionCookie(cookie)!,
        };
      };
      const feeEarnerSession = makeActorSession(
        feeEarner,
        feeEarner.roles ?? ['fee_earner'],
        'fe@notalawfirm.example',
      );
      const riskSession = makeActorSession(
        riskOfficer,
        riskOfficer.roles ?? ['risk_compliance'],
        'risk@notalawfirm.example',
      );
      const partnerSession = makeActorSession(
        partner,
        partner.roles ?? ['partner', 'managing_partner'],
        'partner@notalawfirm.example',
      );

      // 1. Refer a matter with a £10,000 estimate (below £50,000 partner sign-off threshold), and verify existing Prospective fixture M-000016 is refused on submit_referred at £75,000
      const fixtureM16 = store.matters.find((m) => m.id === 'M-000016')!;
      const fixtureM16ReferHigh = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...fixtureM16,
              feeEstimateGbp: 75000,
              agreedFeeCapGbp: 75000,
            },
            { id: fixtureM16.id, byId: feeEarner.id, saveMode: 'submit_referred' },
          ),
      );
      expect(fixtureM16ReferHigh.matter).toBeNull();
      expect(fixtureM16ReferHigh.errors?.costsGovernance).toMatch(
        /partner.*sign-off/i,
      );

      const referLowRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R173 Referred Matter',
              clientId: baseMatter.clientId,
              practiceAreaId: baseMatter.practiceAreaId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              responsiblePartnerId: partner.id,
              supervisingPartnerId: partner.id,
              leadFeeEarnerId: feeEarner.id,
              feeEstimateGbp: 10000,
              agreedFeeCapGbp: 10000,
              parties: [],
            },
            { byId: feeEarner.id, saveMode: 'submit_referred' },
          ),
      );
      expect(referLowRes.errors).toBeUndefined();
      expect(referLowRes.matter?.matterStatusId).toBe(prospectiveStatusId);
      const matterId = referLowRes.matter!.id;

      // 2. Saving the referred matter with a £75,000 estimate and saveMode: 'submit_referred' runs beforeMatterOpen and returns errors.costsGovernance
      const referHighRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...referLowRes.matter!,
              title: 'R173 Referred Matter',
              feeEstimateGbp: 75000,
              agreedFeeCapGbp: 75000,
            },
            { id: matterId, byId: feeEarner.id, saveMode: 'submit_referred' },
          ),
      );
      expect(referHighRes.matter).toBeNull();
      expect(referHighRes.errors?.costsGovernance).toMatch(/partner.*sign-off/i);

      // 3. Raising the estimate to £75,000 on a draft save updates matterOpeningGate.allowProceed to false; Risk approval then keeps the matter in prospectiveStatus until a partner signs off
      const draftHighRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...referLowRes.matter!,
              title: 'R173 Referred Matter',
              feeEstimateGbp: 75000,
              agreedFeeCapGbp: 75000,
            },
            {
              id: matterId,
              byId: feeEarner.id,
              saveMode: 'draft',
              estimateChangeReason: 'Updated estimate above threshold for R173 test.',
            },
          ),
      );
      expect(draftHighRes.errors).toBeUndefined();
      expect(
        (
          draftHighRes.matter?.fieldValues['matterOpeningGate'] as {
            allowProceed?: boolean;
          }
        )?.allowProceed,
      ).toBe(false);

      const riskApproveBeforeSignOff = await runWithActiveActorSession(
        riskSession,
        async () =>
          updateMatterConflictRecord(
            matterId,
            {
              ...draftHighRes.matter!.conflictCheckRecord!,
              status: 'Approved',
              outcomeLabel: 'Approved by Risk & Compliance',
            },
            riskOfficer.id,
          ),
      );
      expect(riskApproveBeforeSignOff.errors).toBeUndefined();
      expect(riskApproveBeforeSignOff.matter?.matterStatusId).toBe(
        prospectiveStatusId,
      );
      expect(riskApproveBeforeSignOff.warnings?.[0]).toMatch(
        /partner cost sign-off/i,
      );

      // 4. S2-07 (R1220/R1221): Raising the cap from £10,000 (v1) to £75,000 (v2) waits for partner
      //    sign-off AND then client agreement before v2 becomes active. Once the partner signs off v2
      //    and client agreement is recorded, the matter transitions to Active.
      const partnerSignOffRes = await runWithActiveActorSession(
        partnerSession,
        async () =>
          signOffMatterCostsRecord(
            matterId,
            partner.id,
            'Approved £75,000 estimate',
          ),
      );
      expect(partnerSignOffRes.errors).toBeUndefined();
      const { getEstimateRevisionRepository } = await import('@/platform/tenantRuntime');
      const { recordMatterEstimateClientResponseRecord } = await import('@/server/estimateRevisionServices');
      const revsAfterPartner = await getEstimateRevisionRepository().listRevisionsForMatter(
        testTenantCtx(partner.id),
        matterId,
      );
      const pendingClientRev = revsAfterPartner.find((r) => r.status === 'pending_client_agreement');
      expect(pendingClientRev).toBeDefined();
      expect(partnerSignOffRes.matter?.matterStatusId).toBe(prospectiveStatusId);
      const clientAcceptRes = await runWithActiveActorSession(
        partnerSession,
        async () =>
          recordMatterEstimateClientResponseRecord(
            {
              matterId,
              expectedRevisionId: pendingClientRev!.id,
              decision: 'accepted',
              note: 'Client agreed to £75,000 cap.',
            },
            partner.id,
          ),
      );
      expect(clientAcceptRes.ok).toBe(true);
      const { openProspectiveMatterRecord } = await import('@/server/services');
      const openRes = await runWithActiveActorSession(
        partnerSession,
        async () => openProspectiveMatterRecord(matterId, partner.id),
      );
      expect(openRes.ok).toBe(true);
      expect(
        (openRes as { ok: true; matter: { matterStatusId: string } }).matter
          .matterStatusId,
      ).toBe(activeStatusId);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R174: loadMatterFormPageData conflict reviewer resolution uses stable team id/code and configured assigneeRoleKey without matching team display names or hard-coding risk_compliance', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const originalRawBase = getActiveTenantRawBaseConfig();
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const nonRiskEmployee = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== partner.id &&
          p.employeeRoleId !== 'employee_role.risk_and_compliance' &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;

      // 1. Team whose display name (not id or code) equals assigneeTeamKey is NOT picked
      const nameOnlyTeam = {
        id: 'TM-R174-NAME-ONLY',
        name: 'custom-team-key-by-name',
        description: 'Name collision test team',
        memberIds: [nonRiskEmployee.id],
        leadIds: [nonRiskEmployee.id],
        practiceAreaIds: [],
        active: true,
        createdById: partner.id,
        createdAt: new Date().toISOString(),

        updatedById: partner.id,
        updatedAt: new Date().toISOString(),
      };
      store.teams.push(nameOnlyTeam);
      await getHrAndRbacRepository().putTeam(
        testTenantCtx(partner.id),
        nameOnlyTeam,
      );

      setActiveTenantConfigForTesting({
        ...originalRawBase,
        conflictReview: {
          assigneeTeamKey: 'custom-team-key-by-name',
        },
      });
      const formByName = await runAsTestActor(partner.id, () =>
        loadMatterFormPageData(partner.id, {}),
      );
      expect(
        formByName?.suggestedMatterGovernanceAssignees.riskReviewerId,
      ).toBeNull();

      // 2. Custom assigneeRoleKey selects a holder of that role, not a holder of risk_compliance (and R180d: scopes to assigneeTeamKey when configured)
      nonRiskEmployee.employeeRoleId = 'employee_role.custom_conflict_reviewer';
      await getPartyRepository().putPerson(
        testTenantCtx(partner.id),
        nonRiskEmployee,
      );
      const emptyCustomTeamId = 'TM-R174-EMPTY-TEAM';
      const emptyCustomTeam = {
        id: emptyCustomTeamId,
        name: 'Conflict Review Team Without Custom Role Holder',
        description: 'Team that does not include nonRiskEmployee',
        memberIds: [partner.id],
        leadIds: [partner.id],
        practiceAreaIds: [],
        active: true,
        createdById: partner.id,
        createdAt: new Date().toISOString(),

        updatedById: partner.id,
        updatedAt: new Date().toISOString(),
      };
      store.teams.push(emptyCustomTeam);
      await getHrAndRbacRepository().putTeam(
        testTenantCtx(partner.id),
        emptyCustomTeam,
      );
      setActiveTenantConfigForTesting({
        ...originalRawBase,
        conflictReview: {
          assigneeTeamKey: emptyCustomTeamId,
          assigneeRoleKey: 'employee_role.custom_conflict_reviewer',
        },
      });
      const formRoleOutsideTeam = await runAsTestActor(partner.id, () =>
        loadMatterFormPageData(partner.id, {}),
      );
      expect(
        formRoleOutsideTeam?.suggestedMatterGovernanceAssignees.riskReviewerId,
      ).toBeNull();

      setActiveTenantConfigForTesting({
        ...originalRawBase,
        conflictReview: {
          assigneeRoleKey: 'employee_role.custom_conflict_reviewer',
        },
      });
      const formCustomRole = await runAsTestActor(partner.id, () =>
        loadMatterFormPageData(partner.id, {}),
      );
      expect(
        formCustomRole?.suggestedMatterGovernanceAssignees.riskReviewerId,
      ).toBe(nonRiskEmployee.id);
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R175: user with risk:view (and matter:create/edit) but without matter:restricted:access cannot submit_cleared on an unapproved restricted match unless recording status Approved', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const originalRawBase = getActiveTenantRawBaseConfig();
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const customReviewer = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== partner.id &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;

      // Create a restricted staff matter invisible to customReviewer (since customReviewer lacks matter:restricted:access)
      const r175StaffMatter = {
        ...structuredClone(baseMatter),
        id: 'M-R175-STAFF',
        matterNumber: 'STF175-0001',
        title: 'Restricted Staff Matter R175',
        isStaffMatter: true,
        restrictedAccessUserIds: [partner.id],
        responsiblePartnerId: partner.id,
        supervisingPartnerId: partner.id,
        leadFeeEarnerId: partner.id,
        teamMemberIds: [partner.id],
        parties: [
          {
            id: 'pty-r175-secret',
            name: 'ConfidentialStaffTarget Ltd',
            entityType: 'organisation' as const,
            role: 'Opponent',
            relationshipCode: 'OP',
            capacityCodes: ['CAP_DEFENDANT'],
            alignment: 'adverse' as const,
            linkedRecordId: null,
          },
        ],
      };
      await getMatterRepository().putMatter(
        testTenantCtx(partner.id),
        r175StaffMatter,
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [partner.id] },
      );

      // Grant customReviewer a role with risk:view, matter:create, and matter:edit, but NOT matter:restricted:access
      const currentRbac = getActiveTenantConfiguration().rbac;
      const customRoles = {
        ...currentRbac.roles,
        junior_risk_reviewer: {
          key: 'junior_risk_reviewer',
          label: 'Junior Risk Reviewer',
          description: 'Can view risk queue and edit matters without unrestricted staff matter access',
          permissions: [
            'matter:view',
            'matter:create',
            'matter:edit',
            'risk:view',
          ] as never,
        },
      };
      await getHrAndRbacRepository().putRbacConfigOverride(
        testTenantCtx(partner.id),
        {
          ...currentRbac,
          roles: customRoles,
        },
      );
      customReviewer.roles = ['junior_risk_reviewer' as never];
      await getPartyRepository().putPerson(
        testTenantCtx(partner.id),
        customReviewer,
      );

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const reviewerCookie = createSignedEntraSessionCookie({
        personId: customReviewer.id,
        tenantId: 'not-a-law-firm',
        oid: customReviewer.entraObjectId ?? '00000000-0000-4000-8000-000000000175',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: customReviewer.id,
        email: customReviewer.emails[0]?.address ?? 'jr@notalawfirm.example',
        displayName: 'Junior Reviewer',
        entraRoles: ['junior_risk_reviewer'],
        mappedRoles: ['junior_risk_reviewer'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const reviewerSession = {
        personId: customReviewer.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['junior_risk_reviewer'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(reviewerCookie)!,
      };

      // 1. Attempting submit_cleared with conflictCheckRecord.status === 'Cleared' is refused because the restricted match is unapproved
      const clearedAttempt = await runWithActiveActorSession(
        reviewerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R175 Matter With Restricted Hit',
              clientId: baseMatter.clientId,
              practiceAreaId: baseMatter.practiceAreaId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              responsiblePartnerId: partner.id,
              supervisingPartnerId: partner.id,
              leadFeeEarnerId: customReviewer.id,
              feeEstimateGbp: 5000,
              parties: [
                {
                  id: 'pty-r175-1',
                  name: 'ConfidentialStaffTarget Ltd',
                  entityType: 'organisation',
                  role: 'Opponent',
                  relationshipCode: 'OP',
                  capacityCodes: ['CAP_DEFENDANT'],
                  alignment: 'adverse',
                  linkedRecordId: null,
                },
              ],
              conflictCheckRecord: {
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
                declarationConfirmed: true,
                reviewerMessage: '',
                lastRunAtDisplay: null,
                lastRunById: null,
                lastRunByName: null,
                parties: [],
                matches: [],
                runs: [],
                comments: [],
              },
            },
            { byId: customReviewer.id, saveMode: 'submit_cleared' },
          ),
      );
      expect(clearedAttempt.matter).toBeNull();
      expect(clearedAttempt.errors?.conflict).toMatch(/referred to Risk/i);

      // 2. Saving with conflictCheckRecord.status === 'Approved' succeeds and records the restricted match ID in approvedRestrictedMatchIds
      const approvedAttempt = await runWithActiveActorSession(
        reviewerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R175 Matter With Restricted Hit',
              clientId: baseMatter.clientId,
              practiceAreaId: baseMatter.practiceAreaId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              responsiblePartnerId: partner.id,
              supervisingPartnerId: partner.id,
              leadFeeEarnerId: customReviewer.id,
              feeEstimateGbp: 5000,
              parties: [
                {
                  id: 'pty-r175-1',
                  name: 'ConfidentialStaffTarget Ltd',
                  entityType: 'organisation',
                  role: 'Opponent',
                  relationshipCode: 'OP',
                  capacityCodes: ['CAP_DEFENDANT'],
                  alignment: 'adverse',
                  linkedRecordId: null,
                },
              ],
              conflictCheckRecord: {
                status: 'Approved',
                outcomeLabel: 'Approved by Risk & Compliance',
                declarationConfirmed: true,
                reviewerMessage: 'Approved after review',
                lastRunAtDisplay: null,
                lastRunById: null,
                lastRunByName: null,
                parties: [],
                matches: [],
                runs: [],
                comments: [],
              },
            },
            { byId: customReviewer.id, saveMode: 'submit_cleared' },
          ),
      );
      expect(approvedAttempt.errors).toBeUndefined();
      expect(approvedAttempt.matter).not.toBeNull();
      const restrictedIds = approvedAttempt.matter!.conflictCheckRecord!.matches
        .filter((m) => m.restricted)
        .map((m) => m.id);
      expect(restrictedIds.length).toBeGreaterThan(0);
      expect(
        approvedAttempt.matter!.conflictCheckRecord!.approvedRestrictedMatchIds,
      ).toEqual(restrictedIds);
    } finally {
      void originalRawBase;
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R176: saveMatterRecord builds ConflictCheckRecord on the server, preserving stored comments and runs and rejecting forged risk approvals', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const riskOfficer = store.people.find((p) =>
        (p.roles ?? []).includes('risk_compliance'),
      )!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== partner.id &&
          p.id !== riskOfficer.id &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const feeEarnerCookie = createSignedEntraSessionCookie({
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        oid: feeEarner.entraObjectId ?? '00000000-0000-4000-8000-000000000176',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: feeEarner.id,
        email: feeEarner.emails[0]?.address ?? 'fe@notalawfirm.example',
        displayName: 'Fee Earner',
        entraRoles: feeEarner.roles ?? ['fee_earner'],
        mappedRoles: feeEarner.roles ?? ['fee_earner'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const feeEarnerSession = {
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: feeEarner.roles ?? ['fee_earner'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(feeEarnerCookie)!,
      };

      // Seed a draft matter with an existing comment and server run
      const initialSave = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R176 Audit Integrity Matter',
              clientId: baseMatter.clientId,
              practiceAreaId: baseMatter.practiceAreaId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              responsiblePartnerId: partner.id,
              supervisingPartnerId: partner.id,
              leadFeeEarnerId: feeEarner.id,
              feeEstimateGbp: 5000,
              parties: [],
              conflictCheckRecord: {
                status: 'In progress',
                outcomeLabel: 'Pending',
                declarationConfirmed: false,
                reviewerMessage: '',
                lastRunAtDisplay: null,
                lastRunById: null,
                lastRunByName: null,
                parties: [],
                matches: [],
                runs: [],
                comments: [
                  {
                    id: 'comment-original-1',
                    authorId: feeEarner.id,
                    authorName: 'Fee Earner',
                    authorRole: 'Solicitor',
                    atDisplay: '2026-01-01',
                    text: 'Original conflict note that must not be deleted',
                  },
                ],
              },
            },
            { byId: feeEarner.id, saveMode: 'draft' },
          ),
      );
      expect(initialSave.errors).toBeUndefined();
      const matterId = initialSave.matter!.id;
      const originalRunId =
        initialSave.matter!.conflictCheckRecord!.runs[0]!.id;

      // Fee earner now attempts to forge status: 'Approved', approvedById: riskOfficer.id, wipe comments: [], and inject runs: [{ id: 'forged' }]
      const forgedSave = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...initialSave.matter!,
              title: 'R176 Audit Integrity Matter',
              conflictCheckRecord: {
                status: 'Approved',
                outcomeLabel: 'Approved by Risk & Compliance',
                declarationConfirmed: true,
                reviewerMessage: 'Forged approval',
                lastRunAtDisplay: null,
                lastRunById: null,
                lastRunByName: null,
                approvedById: riskOfficer.id,
                approvedByName: 'Forged Risk Officer',
                approvedAtDisplay: '2099-01-01',
                parties: [],
                matches: [],
                runs: [
                  {
                    id: 'forged',
                    runAtDisplay: '2099-01-01',
                    runById: riskOfficer.id,
                    runByName: 'Forged Risk Officer',
                    searchTerms: ['forged'],
                    partiesCount: 99,
                    matchesCount: 0,
                    potentialConflictsCount: 0,
                  },
                ],
                comments: [],
              } as never,
            },
            { id: matterId, byId: feeEarner.id, saveMode: 'draft' },
          ),
      );
      expect(forgedSave.errors).toBeUndefined();
      const storedRecord = forgedSave.matter!.conflictCheckRecord!;
      expect(storedRecord.status).not.toBe('Approved');
      expect(storedRecord.approvedById).toBeNull();
      expect(storedRecord.approvedByName).toBeNull();
      expect(
        storedRecord.comments.some((c) => c.id === 'comment-original-1'),
      ).toBe(true);
      expect(storedRecord.runs.some((r) => r.id === originalRunId)).toBe(true);
      expect(storedRecord.runs.some((r) => r.id === 'forged')).toBe(false);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R177: reconcileServerConflictMatches preserves restricted enquiry labels and resolveMatterConflictCheckRecord uses blank date fallbacks', () => {
    const reconciled = reconcileServerConflictMatches({
      serverMatches: [
        {
          id: 'match-restricted-enq-1',
          partyId: 'pty-1',
          partyName: 'Restricted Enquirer',
          matchedRecordId: '',
          matchedRecordName: 'Match on a restricted enquiry',
          matchedRecordType: 'matter',
          strength: 'Exact',
          whereFound: 'Restricted enquiry: refer to Risk',
          matterId: null,
          matterNumber: null,
          responsiblePartnerId: null,
          responsiblePartnerName: '',
          dateLabel: '',
          matchedOn: 'Restricted enquiry: refer to Risk',
          restricted: true,
          disposition: 'potential_conflict',
          note: 'Match on a restricted enquiry — must be referred to Risk & Compliance.',
        },
      ],
      canReviewConditions: false,
    });
    expect(reconciled[0]?.matchedRecordName).toBe(
      'Match on a restricted enquiry',
    );
    expect(reconciled[0]?.whereFound).toBe('Restricted enquiry: refer to Risk');
    expect(reconciled[0]?.matchedOn).toBe('Restricted enquiry: refer to Risk');

    const store = loadCommittedSeedStore();
    const baseMatter = structuredClone(store.matters[0]!);
    delete baseMatter.conflictCheckRecord;
    baseMatter.conflictCheckDate = null;
    const fallbackRecord = resolveMatterConflictCheckRecord(
      baseMatter,
      store.people,
      store.organisations,
    );
    expect(fallbackRecord.lastRunAtDisplay).toBe('');
    expect(fallbackRecord.submittedAtDisplay).toBe('');
    expect(fallbackRecord.approvedAtDisplay).toBe('');
    expect(fallbackRecord.runs[0]?.runAtDisplay).toBe('');
  });

  it('R178: draft saves of unopened matters set matterOpeningGate.allowProceed to false, and signOffMatterCostsRecord fails closed when an enabled beforeMatterOpen extension fails to load', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const originalRawBase = getActiveTenantRawBaseConfig();
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const riskOfficer = store.people.find((p) =>
        (p.roles ?? []).includes('risk_compliance'),
      )!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          p.id !== partner.id &&
          p.id !== riskOfficer.id &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;
      const prospectiveStatusId = store.values.find(
        (v) =>
          v.listKey === 'matter_status' &&
          v.label === 'Prospective / Enquiry',
      )!.id;

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const makeSession = (
        person: typeof partner,
        roles: string[],
        email: string,
      ) => {
        const cookie = createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid: person.entraObjectId ?? `00000000-0000-4000-8000-${person.id}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: person.id,
          email,
          displayName: `${person.firstName} ${person.surname}`,
          entraRoles: roles,
          mappedRoles: roles,
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        });
        return {
          personId: person.id,
          tenantId: 'not-a-law-firm',
          tokenRoles: roles,
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: verifySignedEntraSessionCookie(cookie)!,
        };
      };

      const feeEarnerSession = makeSession(
        feeEarner,
        feeEarner.roles ?? ['fee_earner'],
        'fe-r178@notalawfirm.example',
      );
      const riskSession = makeSession(
        riskOfficer,
        riskOfficer.roles ?? ['risk_compliance'],
        'risk-r178@notalawfirm.example',
      );
      const partnerSession = makeSession(
        partner,
        partner.roles ?? ['partner', 'managing_partner'],
        'partner-r178@notalawfirm.example',
      );

      // Part 1: Refer a matter (£10,000, below threshold), then save it as a draft -> matterOpeningGate.allowProceed becomes false -> Risk approval keeps matter Prospective (and verify existing Prospective fixture M-000008 behaves identically on draft save)
      const fixtureM8 = store.matters.find((m) => m.id === 'M-000008')!;
      const fixtureM8Draft = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...fixtureM8,
              title: `${fixtureM8.title} (Draft)`,
            },
            { id: fixtureM8.id, byId: feeEarner.id, saveMode: 'draft' },
          ),
      );
      expect(fixtureM8Draft.errors).toBeUndefined();
      expect(
        (
          fixtureM8Draft.matter?.fieldValues['matterOpeningGate'] as {
            allowProceed?: boolean;
          }
        )?.allowProceed,
      ).toBe(false);

      const referRes = await runWithActiveActorSession(feeEarnerSession, async () =>
        saveMatterRecord(
          {
            title: 'R178 Draft Gate Reset Matter',
            clientId: baseMatter.clientId,
            practiceAreaId: baseMatter.practiceAreaId,
            workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
            responsiblePartnerId: partner.id,
            supervisingPartnerId: partner.id,
            leadFeeEarnerId: feeEarner.id,
            feeEstimateGbp: 10000,
            agreedFeeCapGbp: 10000,
            parties: [],
          },
          { byId: feeEarner.id, saveMode: 'submit_referred' },
        ),
      );
      expect(referRes.errors).toBeUndefined();
      expect(
        (
          referRes.matter?.fieldValues['matterOpeningGate'] as {
            allowProceed?: boolean;
          }
        )?.allowProceed,
      ).toBe(true);
      const matterId = referRes.matter!.id;

      const draftSaveAfterRefer = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...referRes.matter!,
              title: 'R178 Draft Gate Reset Matter (Edited Draft)',
              feeEstimateGbp: 10000,
              agreedFeeCapGbp: 10000,
            },
            { id: matterId, byId: feeEarner.id, saveMode: 'draft' },
          ),
      );
      expect(draftSaveAfterRefer.errors).toBeUndefined();
      expect(
        (
          draftSaveAfterRefer.matter?.fieldValues['matterOpeningGate'] as {
            allowProceed?: boolean;
          }
        )?.allowProceed,
      ).toBe(false);

      const riskApproveAfterDraft = await runWithActiveActorSession(
        riskSession,
        async () =>
          updateMatterConflictRecord(
            matterId,
            {
              ...draftSaveAfterRefer.matter!.conflictCheckRecord!,
              status: 'Approved',
              outcomeLabel: 'Approved by Risk & Compliance',
            },
            riskOfficer.id,
          ),
      );
      expect(riskApproveAfterDraft.errors).toBeUndefined();
      expect(riskApproveAfterDraft.matter?.matterStatusId).toBe(
        prospectiveStatusId,
      );
      expect(riskApproveAfterDraft.warnings?.length).toBeGreaterThan(0);

      // Part 2: When an enabled beforeMatterOpen extension fails to load, signOffMatterCostsRecord fails closed and does not activate the matter
      const tmpLoadFailDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'nalf-r178-load-fail-'),
      );
      const prevPkgDir = process.env.PLATFORM_TENANT_PACKAGE_DIR;
      try {
        fs.mkdirSync(path.join(tmpLoadFailDir, 'config'), { recursive: true });
        const extSubDir = path.join(
          tmpLoadFailDir,
          'extensions',
          'missing-open-gate-r178',
        );
        fs.mkdirSync(extSubDir, { recursive: true });
        fs.writeFileSync(
          path.join(tmpLoadFailDir, 'config', 'base.json'),
          JSON.stringify({
            ...originalRawBase,
            enabledExtensions: ['missing-open-gate-r178'],
          }),
          'utf8',
        );
        fs.writeFileSync(
          path.join(extSubDir, 'manifest.json'),
          JSON.stringify({
            id: 'missing-open-gate-r178',
            name: 'Missing Open Gate R178',
            version: '1.0.0',
            description: 'Missing from generated registry to trigger load error',
            supportedCoreApiRange: '^2.0.0',
            permissions: ['matter:open:gate'],
            hooks: ['beforeMatterOpen'],
          }),
          'utf8',
        );
        process.env.PLATFORM_TENANT_PACKAGE_DIR = tmpLoadFailDir;
        setActiveTenantConfigForTesting(null);
        getPlatformExtensionHost();
        expect(
          getExtensionHostLoadErrors().some(
            (e) =>
              e.extensionId === 'missing-open-gate-r178' &&
              e.declaredHooks?.includes('beforeMatterOpen'),
          ),
        ).toBe(true);

        const signOffUnderLoadErr = await runWithActiveActorSession(
          partnerSession,
          async () =>
            signOffMatterCostsRecord(
              matterId,
              partner.id,
              'Attempt sign-off while beforeMatterOpen extension failed to load',
            ),
        );
        expect(signOffUnderLoadErr.errors).toBeUndefined();
        expect(signOffUnderLoadErr.matter?.matterStatusId).toBe(
          prospectiveStatusId,
        );
        expect(
          (
            signOffUnderLoadErr.matter?.fieldValues['matterOpeningGate'] as {
              allowProceed?: boolean;
            }
          )?.allowProceed,
        ).toBe(false);
        expect(signOffUnderLoadErr.warnings?.[0]).toBe(
          "A required opening check couldn't run. Please contact your administrator.",
        );
      } finally {
        if (prevPkgDir === undefined) {
          delete process.env.PLATFORM_TENANT_PACKAGE_DIR;
        } else {
          process.env.PLATFORM_TENANT_PACKAGE_DIR = prevPkgDir;
        }
        setActiveTenantConfigForTesting(null);
        fs.rmSync(tmpLoadFailDir, { recursive: true, force: true });
      }
    } finally {
      setActiveTenantConfigForTesting(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R179: saveMatterRecord, updateMatterConflictRecord, and signOffMatterCostsRecord enforce evaluateMatterKeyDateOpeningGate when requiredKeyDateTypeIds are configured', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const riskOfficer = store.people.find((p) =>
        (p.roles ?? []).includes('risk_compliance'),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;
      const prospectiveStatusId = store.values.find(
        (v) =>
          v.listKey === 'matter_status' &&
          v.label === 'Prospective / Enquiry',
      )!.id;

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const makeSession = (
        person: typeof partner,
        roles: string[],
        email: string,
      ) => {
        const cookie = createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid: person.entraObjectId ?? `00000000-0000-4000-8000-${person.id}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: person.id,
          email,
          displayName: `${person.firstName} ${person.surname}`,
          entraRoles: roles,
          mappedRoles: roles,
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        });
        return {
          personId: person.id,
          tenantId: 'not-a-law-firm',
          tokenRoles: roles,
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: verifySignedEntraSessionCookie(cookie)!,
        };
      };

      const partnerSession = makeSession(
        partner,
        partner.roles ?? ['partner', 'managing_partner', 'admin'],
        'partner-r179@notalawfirm.example',
      );
      const riskSession = makeSession(
        riskOfficer,
        riskOfficer.roles ?? ['risk_compliance'],
        'risk-r179@notalawfirm.example',
      );

      // 1. Existing Prospective fixture M-000008 whose Stage 1 preconditions keep it Prospective stays Prospective with a key-date warning,
      //    while a ready-to-open existing matter (fixtureM8ReadyOpenWithoutKd) or ready-to-open brand-new matter (newOpenWithoutKd) requiring 'limitation' is refused on submit_cleared without the required key date
      const fixtureM8 = store.matters.find((m) => m.id === 'M-000008')!;
      const r179ClearedConflict = {
        status: 'Cleared' as const,
        outcomeLabel: 'Cleared by fee earner' as const,
        declarationConfirmed: true,
        reviewerMessage: '',
        lastRunAtDisplay: '19 Nov 2026',
        lastRunById: partner.id,
        lastRunByName: `${partner.firstName} ${partner.surname}`,
        submittedAtDisplay: '19 Nov 2026',
        submittedById: partner.id,
        submittedByName: `${partner.firstName} ${partner.surname}`,
        approvedAtDisplay: null,
        approvedById: null,
        approvedByName: null,
        parties: [],
        matches: [],
        comments: [],
        runs: [],
      };
      const fixtureM8OpenWithoutKd = await runWithActiveActorSession(
        partnerSession,
        async () =>
          saveMatterRecord(
            {
              ...fixtureM8,
              matterTypeId: 'matter_type.litigation',
              conflictCheckRecord: r179ClearedConflict,
            },
            { id: fixtureM8.id, byId: partner.id, saveMode: 'submit_cleared' },
          ),
      );
      expect(fixtureM8OpenWithoutKd.errors).toBeUndefined();
      expect(fixtureM8OpenWithoutKd.matter?.matterStatusId).toBe(
        prospectiveStatusId,
      );
      expect(fixtureM8OpenWithoutKd.matter?.openedAt).toBeNull();
      expect(
        fixtureM8OpenWithoutKd.warnings?.some((w) =>
          /required key date.*Limitation date/i.test(w),
        ),
      ).toBe(true);

      const fixtureM8ReadyOpenWithoutKd = await runWithActiveActorSession(
        partnerSession,
        async () =>
          saveMatterRecord(
            {
              ...fixtureM8OpenWithoutKd.matter!,
              clientId: baseMatter.clientId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              matterTypeId: 'matter_type.litigation',
              conflictCheckRecord: r179ClearedConflict,
            },
            { id: fixtureM8.id, byId: partner.id, saveMode: 'submit_cleared' },
          ),
      );
      expect(fixtureM8ReadyOpenWithoutKd.matter).toBeNull();
      expect(fixtureM8ReadyOpenWithoutKd.errors?.keyDates).toMatch(
        /Matter cannot open until required key date\(s\) are recorded or marked not applicable.*Limitation date/i,
      );

      const newOpenWithoutKd = await runWithActiveActorSession(
        partnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R179 Litigation Matter Requiring Limitation Date',
              clientId: baseMatter.clientId,
              practiceAreaId: 'work_type.dispute_resolution',
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              matterTypeId: 'matter_type.litigation',
              responsiblePartnerId: partner.id,
              supervisingPartnerId: partner.id,
              leadFeeEarnerId: partner.id,
              feeEstimateGbp: 10000,
              agreedFeeCapGbp: 10000,
              parties: [],
              conflictCheckRecord: r179ClearedConflict,
            },
            { byId: partner.id, saveMode: 'submit_cleared' },
          ),
      );
      expect(newOpenWithoutKd.matter).toBeNull();
      expect(newOpenWithoutKd.errors?.keyDates).toMatch(
        /This matter can't open until its required key dates are added or marked not applicable.*Limitation date/i,
      );

      // 2. Saving as a draft succeeds; attempting to open the saved draft without the required key date is refused with errors.keyDates
      const draftRes = await runWithActiveActorSession(partnerSession, async () =>
        saveMatterRecord(
          {
            title: 'R179 Litigation Matter Requiring Limitation Date',
            clientId: baseMatter.clientId,
            practiceAreaId: 'work_type.dispute_resolution',
            workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
            matterTypeId: 'matter_type.litigation',
            responsiblePartnerId: partner.id,
            supervisingPartnerId: partner.id,
            leadFeeEarnerId: partner.id,
            feeEstimateGbp: 10000,
            agreedFeeCapGbp: 10000,
            parties: [],
            conflictCheckRecord: {
              ...r179ClearedConflict,
              status: 'In progress',
              outcomeLabel: 'Pending',
              declarationConfirmed: false,
            },
          },
          { byId: partner.id, saveMode: 'draft' },
        ),
      );
      expect(draftRes.errors).toBeUndefined();
      const draftId = draftRes.matter!.id;

      const draftOpenWithoutKd = await runWithActiveActorSession(
        partnerSession,
        async () =>
          saveMatterRecord(
            {
              ...draftRes.matter!,
              title: 'R179 Litigation Matter Requiring Limitation Date',
            },
            { id: draftId, byId: partner.id, saveMode: 'submit_cleared' },
          ),
      );
      expect(draftOpenWithoutKd.matter).toBeNull();
      expect(draftOpenWithoutKd.errors?.keyDates).toMatch(
        /Matter cannot open until required key date\(s\) are recorded or marked not applicable.*Limitation date/i,
      );

      // 3. Risk approval on a draft/referred matter missing its required key date keeps matterStatusId as Prospective
      const riskApproveWithoutKd = await runWithActiveActorSession(riskSession, async () =>
        updateMatterConflictRecord(
          draftId,
          {
            ...draftRes.matter!.conflictCheckRecord!,
            status: 'Approved',
            outcomeLabel: 'Approved by Risk & Compliance',
          },
          riskOfficer.id,
        ),
      );
      expect(riskApproveWithoutKd.errors).toBeUndefined();
      expect(riskApproveWithoutKd.matter?.matterStatusId).toBe(
        prospectiveStatusId,
      );
      expect(riskApproveWithoutKd.warnings?.[0]).toMatch(/required key dates/i);

      // 4. Recording the required key date as Not applicable (or adding it) allows saveMatterRecord(submit_cleared) to open the matter
      const naRes = await runWithActiveActorSession(partnerSession, () =>
        recordKeyDateNotApplicableRecord(
          {
            matterId: draftId,
            keyDateTypeId: 'limitation',
            reason:
              'Declaratory relief only; statutory limitation period does not apply.',
          },
          partner.id,
        ),
      );
      expect(naRes.ok).toBe(true);
      expect(naRes.error).toBeUndefined();

      const openWithKdRes = await runWithActiveActorSession(
        partnerSession,
        async () =>
          saveMatterRecord(
            {
              ...riskApproveWithoutKd.matter!,
              title: 'R179 Litigation Matter Requiring Limitation Date',
            },
            { id: draftId, byId: partner.id, saveMode: 'submit_cleared' },
          ),
      );
      expect(openWithKdRes.errors).toBeUndefined();
      expect(openWithKdRes.matter).not.toBeNull();
      expect(openWithKdRes.matter?.matterStatusId).not.toBe(
        prospectiveStatusId,
      );
      expect(openWithKdRes.matter?.matterNumber).not.toBe('DRAFT');
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R181: saveMatterRecord enforces conflict-decision and opening gate on status transition out of Prospective, allows stage edits while Prospective, and saveMatterAction filters opts', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const feeEarner = store.people.find(
        (p) =>
          p.isEmployee &&
          (p.roles ?? []).includes('fee_earner') &&
          !(p.roles ?? []).includes('partner') &&
          !(p.roles ?? []).includes('managing_partner') &&
          !(p.roles ?? []).includes('admin') &&
          !(p.roles ?? []).includes('risk_compliance'),
      )!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;
      const partnerCtx = testTenantCtx(partner.id);
      const baseEnquiry = (
        await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(partnerCtx)
      )[0]!;
      const prospectiveStatusId = store.values.find(
        (v) =>
          v.listKey === 'matter_status' &&
          v.label === 'Prospective / Enquiry',
      )!.id;
      const activeStatusId = store.values.find(
        (v) => v.listKey === 'matter_status' && v.label === 'Active',
      )!.id;
      const alternateStageId =
        store.values.find(
          (v) =>
            v.listKey === 'matter_stage' && v.id !== baseMatter.stageId,
        )?.id ?? 'matter_stage.stage_2_investigation_and_preparation';

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const makeSession = (
        person: typeof partner,
        roles: string[],
        email: string,
      ) => {
        const cookie = createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid: person.entraObjectId ?? `00000000-0000-4000-8000-${person.id}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: person.id,
          email,
          displayName: `${person.firstName} ${person.surname}`,
          entraRoles: roles,
          mappedRoles: roles,
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        });
        return {
          personId: person.id,
          tenantId: 'not-a-law-firm',
          tokenRoles: roles,
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: verifySignedEntraSessionCookie(cookie)!,
        };
      };

      const feeEarnerSession = makeSession(
        feeEarner,
        feeEarner.roles ?? ['fee_earner'],
        'fee-earner-r181@notalawfirm.example',
      );
      const partnerSession = makeSession(
        partner,
        partner.roles ?? ['partner', 'managing_partner', 'admin'],
        'partner-r181@notalawfirm.example',
      );

      // Seed a restricted enquiry invisible to feeEarner so the party produces a restricted conflict match
      await getIntakeQuoteRepository().putEnquiry(partnerCtx, {
        ...structuredClone(baseEnquiry),
        id: 'ENQ-R181-RESTRICTED',
        reference: 'ENQ-R181-RESTRICTED',
        status: 'Draft',
        firstName: 'Restricted',
        lastName: 'CounterpartyR181',
        summary: 'Private draft enquiry belonging to partner',
        convertedMatterId: null,
        createdById: partner.id,
        createdAt: new Date().toISOString(),
        takenById: partner.id,
      });

      // 1. Refer a matter with a restricted match, then attempt to open it by setting matterStatusId: Active with no saveMode
      const referredRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R181 Referred Restricted Match Matter',
              clientId: baseMatter.clientId,
              practiceAreaId: baseMatter.practiceAreaId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              responsiblePartnerId: partner.id,
              supervisingPartnerId: partner.id,
              leadFeeEarnerId: feeEarner.id,
              feeEstimateGbp: 10000,
              agreedFeeCapGbp: 10000,
              parties: [
                {
                  id: 'pty-r181-1',
                  name: 'Restricted CounterpartyR181',
                  role: 'Opponent',
                  entityType: 'person',
                  linkedRecordId: null,
                },
              ],
            },
            { byId: feeEarner.id, saveMode: 'submit_referred' },
          ),
      );
      expect(referredRes.errors).toBeUndefined();
      expect(referredRes.matter?.matterStatusId).toBe(prospectiveStatusId);
      expect(referredRes.matter?.conflictCheckRecord?.status).toBe('Referred');
      const referredId = referredRes.matter!.id;

      const bypassOpenRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...referredRes.matter!,
              matterStatusId: activeStatusId,
            },
            { id: referredId, byId: feeEarner.id },
          ),
      );
      expect(bypassOpenRes.matter).toBeNull();
      expect(bypassOpenRes.errors?.conflict).toMatch(
        /cannot open until its conflict check is cleared or approved by Risk/i,
      );
      expect(
        (
          await getMatterRepository().getMatterById(
            testTenantCtx(partner.id),
            referredId,
          )
        )?.matterStatusId,
      ).toBe(prospectiveStatusId);

      // 2. Edit while waiting for Risk: a referred matter above the £50,000 sign-off threshold with no sign-off allows a stage change (no saveMode) while keeping the matter Prospective and matterOpeningGate.allowProceed === false
      const highEstimateDraftRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...referredRes.matter!,
              feeEstimateGbp: 75000,
              agreedFeeCapGbp: 75000,
            },
            {
              id: referredId,
              byId: feeEarner.id,
              saveMode: 'draft',
              estimateChangeReason: 'Updated estimate above threshold for R181 test.',
            },
          ),
      );
      expect(highEstimateDraftRes.errors).toBeUndefined();

      const stageChangeRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...highEstimateDraftRes.matter!,
              stageId: alternateStageId,
            },
            { id: referredId, byId: feeEarner.id },
          ),
      );
      expect(stageChangeRes.errors).toBeUndefined();
      expect(stageChangeRes.matter).not.toBeNull();
      expect(stageChangeRes.matter?.matterStatusId).toBe(prospectiveStatusId);
      expect(stageChangeRes.matter?.stageId).toBe(alternateStageId);
      expect(
        (
          stageChangeRes.matter?.fieldValues['matterOpeningGate'] as {
            allowProceed?: boolean;
          }
        )?.allowProceed,
      ).toBe(false);

      // Also verify stage edit on existing Prospective fixture M-000006 (with £75,000 estimate, no saveMode) succeeds and keeps M-000006 Prospective with allowProceed: false
      const fixtureM6 = store.matters.find((m) => m.id === 'M-000006')!;
      const fixtureM6StageRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...fixtureM6,
              feeEstimateGbp: 75000,
              agreedFeeCapGbp: 75000,
              stageId: alternateStageId,
            },
            {
              id: fixtureM6.id,
              byId: feeEarner.id,
              estimateChangeReason: 'Updated M-000006 estimate for R181 test.',
            },
          ),
      );
      expect(fixtureM6StageRes.errors).toBeUndefined();
      expect(fixtureM6StageRes.matter?.matterStatusId).toBe(
        prospectiveStatusId,
      );
      expect(fixtureM6StageRes.matter?.stageId).toBe(alternateStageId);
      expect(
        (
          fixtureM6StageRes.matter?.fieldValues['matterOpeningGate'] as {
            allowProceed?: boolean;
          }
        )?.allowProceed,
      ).toBe(false);

      // 3. saveMatterAction filters opts so unknown/internal options (such as source: 'pms_import') cannot be passed from the client
      setTestEntraSessionOverride(feeEarnerSession.verifiedSession);
      const actionAttemptRes = await saveMatterAction(
        {
          ...stageChangeRes.matter!,
          matterStatusId: activeStatusId,
        },
        {
          id: referredId,
          source: 'pms_import',
          unknownOption: 'dropped',
        } as unknown as {
          id?: string;
          saveMode?: 'draft' | 'submit_cleared' | 'submit_referred';
        },
      );
      setTestEntraSessionOverride(undefined);
      expect(actionAttemptRes.matter).toBeNull();
      expect(actionAttemptRes.errors?.conflict).toMatch(
        /cannot open until its conflict check is cleared or approved by Risk/i,
      );

      // 4. Server-only PMS import (opts.source === 'pms_import') opens the imported matter and writes a 'matter-imported-open' audit entry
      const pmsImportAuditMark = await markAuditPosition();
      const pmsImportRes = await runWithActiveActorSession(
        partnerSession,
        async () =>
          saveMatterRecord(
            {
              matterNumber: 'PMS-R181-0001',
              title: 'R181 Imported PMS Matter',
              clientId: baseMatter.clientId,
              practiceAreaId: baseMatter.practiceAreaId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              matterStatusId: activeStatusId,
              responsiblePartnerId: partner.id,
              leadFeeEarnerId: feeEarner.id,
            },
            { byId: partner.id, source: 'pms_import' },
          ),
      );
      expect(pmsImportRes.errors).toBeUndefined();
      expect(pmsImportRes.matter?.matterStatusId).toBe(activeStatusId);
      expect(
        (await auditEntriesSince(pmsImportAuditMark)).some(
          (a) =>
            a.recordId === pmsImportRes.matter?.id &&
            a.action === 'matter-imported-open',
        ),
      ).toBe(true);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R183: existing open matters without an opening snapshot can be edited and closed without triggering the opening gate, and backfill matterOpeningSnapshot with saveMode backfilled', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const activeStatusId = store.values.find(
        (v) => v.listKey === 'matter_status' && v.label === 'Active',
      )!.id;
      const closedStatusId = store.values.find(
        (v) => v.listKey === 'matter_status' && v.label === 'Closed',
      )!.id;
      const fixtureM3 = store.matters.find((m) => m.id === 'M-000003')!;
      const fixtureM1 = store.matters.find((m) => m.id === 'M-000001')!;
      expect(fixtureM3.matterStatusId).toBe(activeStatusId);
      expect(fixtureM3.feeEstimateGbp).toBe(145000);
      expect(
        fixtureM3.fieldValues?.['matterOpeningSnapshot'],
      ).toBeUndefined();

      const alternateStageId =
        store.values.find(
          (v) =>
            v.listKey === 'matter_stage' && v.id !== fixtureM3.stageId,
        )?.id ?? 'matter_stage.stage_2_investigation_and_preparation';

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const cookie = createSignedEntraSessionCookie({
        personId: partner.id,
        tenantId: 'not-a-law-firm',
        oid: partner.entraObjectId ?? `00000000-0000-4000-8000-${partner.id}`,
        tid: '11111111-2222-3333-4444-000000000000',
        sub: partner.id,
        email: 'partner-r183@notalawfirm.example',
        displayName: `${partner.firstName} ${partner.surname}`,
        entraRoles: partner.roles ?? ['partner', 'managing_partner', 'admin'],
        mappedRoles: partner.roles ?? ['partner', 'managing_partner', 'admin'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      const partnerSession = {
        personId: partner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: partner.roles ?? ['partner', 'managing_partner', 'admin'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(cookie)!,
      };

      // 1. Stage change on M-000003 (£145,000, Active, no opening snapshot) and M-000001 (£8,500) with no saveMode succeeds and writes a backfilled snapshot
      const m3StageRes = await runWithActiveActorSession(partnerSession, async () =>
        saveMatterRecord(
          {
            ...fixtureM3,
            stageId: alternateStageId,
          },
          { id: fixtureM3.id, byId: partner.id },
        ),
      );
      expect(m3StageRes.errors).toBeUndefined();
      expect(m3StageRes.matter?.matterStatusId).toBe(activeStatusId);
      expect(m3StageRes.matter?.stageId).toBe(alternateStageId);
      const backfilledSnap = m3StageRes.matter?.fieldValues?.[
        'matterOpeningSnapshot'
      ] as {
        saveMode?: string;
        capturedAt?: string;
        captureNote?: string;
      };
      expect(backfilledSnap).toBeDefined();
      expect(backfilledSnap.saveMode).toBe('backfilled');
      expect(backfilledSnap.capturedAt).not.toBe(fixtureM3.openedAt);
      expect(backfilledSnap.captureNote).toMatch(/Recorded after opening/i);

      const m1StageRes = await runWithActiveActorSession(partnerSession, async () =>
        saveMatterRecord(
          {
            ...fixtureM1,
            stageId: alternateStageId,
          },
          { id: fixtureM1.id, byId: partner.id },
        ),
      );
      expect(m1StageRes.errors).toBeUndefined();
      expect(m1StageRes.matter?.matterStatusId).toBe(activeStatusId);

      // 2. Closing M-000003 follows only the key dates closure check (not the £145,000 opening gate)
      const kdRes = await runWithActiveActorSession(partnerSession, () =>
        createOrProposeKeyDateRecord(
          {
            matterId: fixtureM3.id,
            keyDateTypeId: 'limitation',
            title: 'R183 Open Key Date Blocking Closure',
            dueDate: '2027-06-01',
            source: 'manual',
            responsiblePersonIds: [partner.id],
            teamId: 'TM-000001',
          },
          partner.id,
        ),
      );
      expect(kdRes.ok).toBe(true);

      const closeBlockedByKd = await runWithActiveActorSession(
        partnerSession,
        async () =>
          saveMatterRecord(
            {
              ...m3StageRes.matter!,
              matterStatusId: closedStatusId,
            },
            { id: fixtureM3.id, byId: partner.id },
          ),
      );
      expect(closeBlockedByKd.matter).toBeNull();
      expect(closeBlockedByKd.errors?.keyDates).toMatch(
        /Cannot close matter while \d+ key date\(s\) remain open/i,
      );
      expect(closeBlockedByKd.errors?.costsGovernance).toBeUndefined();

      // Resolve the open key date(s) (key dates are never deleted) and verify M-000003 closes cleanly despite £145,000 fee estimate without partner sign-off
      const r183KdCtx = testTenantCtx(partner.id);
      for (const kd of await getKeyDateRepository().listKeyDatesForMatter(
        r183KdCtx,
        fixtureM3.id,
      )) {
        await getKeyDateRepository().putKeyDate(
          r183KdCtx,
          { ...kd, status: 'met' },
          { expectedVersion: kd.version },
        );
      }
      const closeSuccessRes = await runWithActiveActorSession(
        partnerSession,
        async () =>
          saveMatterRecord(
            {
              ...m3StageRes.matter!,
              matterStatusId: closedStatusId,
            },
            { id: fixtureM3.id, byId: partner.id },
          ),
      );
      expect(closeSuccessRes.errors).toBeUndefined();
      expect(closeSuccessRes.matter?.matterStatusId).toBe(closedStatusId);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R184: legacy escalated conflict status maps to Referred with no fabricated approver, and once referred only Risk & Compliance can clear or approve a matter', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const feeEarner = store.people.find((p) => p.id === 'P-000002')!;
      const riskOfficer = store.people.find((p) =>
        (p.roles ?? []).includes('risk_compliance'),
      )!;
      const prospectiveStatusId = store.values.find(
        (v) =>
          v.listKey === 'matter_status' &&
          v.label === 'Prospective / Enquiry',
      )!.id;
      const activeStatusId = store.values.find(
        (v) => v.listKey === 'matter_status' && v.label === 'Active',
      )!.id;
      const fixtureM6 = store.matters.find((m) => m.id === 'M-000006')!;
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const makeSession = (
        person: typeof partner,
        roles: string[],
        email: string,
      ) => {
        const cookie = createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid: person.entraObjectId ?? `00000000-0000-4000-8000-${person.id}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: person.id,
          email,
          displayName: `${person.firstName} ${person.surname}`,
          entraRoles: roles,
          mappedRoles: roles,
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        });
        return {
          personId: person.id,
          tenantId: 'not-a-law-firm',
          tokenRoles: roles,
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: verifySignedEntraSessionCookie(cookie)!,
        };
      };

      const feeEarnerSession = makeSession(
        feeEarner,
        feeEarner.roles ?? ['fee_earner'],
        'fe-r184@notalawfirm.example',
      );
      const riskSession = makeSession(
        riskOfficer,
        riskOfficer.roles ?? ['risk_compliance'],
        'risk-r184@notalawfirm.example',
      );

      // 1. resolveMatterConflictCheckRecord for M-000006 (and legacy 'Potential conflict — escalated' with no conflictCheckRecord) returns status: 'Referred' and null approvedById
      const resolvedM6Record = resolveMatterConflictCheckRecord(
        { ...fixtureM6, conflictCheckRecord: undefined },
        store.people,
        store.organisations,
      );
      expect(resolvedM6Record.status).toBe('Referred');
      expect(resolvedM6Record.outcomeLabel).toBe('Referred to risk for review');
      expect(resolvedM6Record.approvedById).toBeNull();
      expect(resolvedM6Record.approvedByName).toBeNull();
      expect(resolvedM6Record.approvedAtDisplay).toBeNull();

      // 2. Saving M-000006 as feeEarner P-000002 with no saveMode, matterStatusId: Active, and estimate lowered to £10,000 is refused with errors.conflict and M-000006 stays Prospective
      const m6OpenAttempt = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...fixtureM6,
              matterStatusId: activeStatusId,
              feeEstimateGbp: 10000,
              agreedFeeCapGbp: 10000,
            },
            { id: fixtureM6.id, byId: feeEarner.id },
          ),
      );
      expect(m6OpenAttempt.matter).toBeNull();
      expect(m6OpenAttempt.errors?.conflict).toMatch(
        /cannot open until its conflict check is cleared or approved by Risk/i,
      );
      expect(
        loadCommittedSeedStore().matters.find((m) => m.id === fixtureM6.id)?.matterStatusId,
      ).toBe(prospectiveStatusId);

      // 3. Refer a new matter as feeEarner, then attempt submit_cleared with status: 'Cleared' as feeEarner -> refused with errors.conflict and stays Referred & Prospective
      const referNewRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R184 Referred Matter Cannot Self-Clear',
              clientId: baseMatter.clientId,
              practiceAreaId: baseMatter.practiceAreaId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              responsiblePartnerId: partner.id,
              supervisingPartnerId: partner.id,
              leadFeeEarnerId: feeEarner.id,
              feeEstimateGbp: 10000,
              agreedFeeCapGbp: 10000,
              parties: [],
            },
            { byId: feeEarner.id, saveMode: 'submit_referred' },
          ),
      );
      expect(referNewRes.errors).toBeUndefined();
      expect(referNewRes.matter?.conflictCheckRecord?.status).toBe('Referred');
      expect(referNewRes.matter?.matterStatusId).toBe(prospectiveStatusId);
      const referredMatterId = referNewRes.matter!.id;

      const feeEarnerSelfClearRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...referNewRes.matter!,
              conflictCheckRecord: {
                ...referNewRes.matter!.conflictCheckRecord!,
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
              },
            },
            {
              id: referredMatterId,
              byId: feeEarner.id,
              saveMode: 'submit_cleared',
            },
          ),
      );
      expect(feeEarnerSelfClearRes.matter).toBeNull();
      expect(feeEarnerSelfClearRes.errors?.conflict).toMatch(
        /referred to Risk.*Only Risk & Compliance can clear or approve/i,
      );
      const storedAfterSelfClear = (await getMatterRepository().getMatterById<import('@/domain/types').Matter>(
        testTenantCtx(partner.id),
        referredMatterId,
      ))!;
      expect(storedAfterSelfClear.conflictCheckRecord?.status).toBe('Referred');
      expect(storedAfterSelfClear.matterStatusId).toBe(prospectiveStatusId);

      // Also verify updateMatterConflictRecord refuses status: 'Cleared' by a non-Risk caller on a referred matter
      const updateSelfClearRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          updateMatterConflictRecord(
            referredMatterId,
            {
              ...storedAfterSelfClear.conflictCheckRecord!,
              status: 'Cleared',
              outcomeLabel: 'Cleared by fee earner',
            },
            feeEarner.id,
          ),
      );
      expect(updateSelfClearRes.matter).toBeNull();
      expect(updateSelfClearRes.errors?.conflict).toMatch(
        /referred to Risk.*Only Risk & Compliance can clear or approve/i,
      );

      // 4. After a Risk user records Approved, the fee earner's submit_cleared succeeds
      const riskApproveRes = await runWithActiveActorSession(riskSession, async () =>
        updateMatterConflictRecord(
          referredMatterId,
          {
            ...storedAfterSelfClear.conflictCheckRecord!,
            status: 'Approved',
            outcomeLabel: 'Approved by Risk & Compliance',
          },
          riskOfficer.id,
        ),
      );
      expect(riskApproveRes.errors).toBeUndefined();
      expect(riskApproveRes.matter?.conflictCheckRecord?.status).toBe(
        'Approved',
      );

      const postApprovalSubmitRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...riskApproveRes.matter!,
              conflictCheckRecord: {
                ...riskApproveRes.matter!.conflictCheckRecord!,
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
              },
            },
            {
              id: referredMatterId,
              byId: feeEarner.id,
              saveMode: 'submit_cleared',
            },
          ),
      );
      expect(postApprovalSubmitRes.errors).toBeUndefined();
      expect(postApprovalSubmitRes.matter).not.toBeNull();
      expect(postApprovalSubmitRes.matter?.matterStatusId).not.toBe(
        prospectiveStatusId,
      );
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R185: saveMatterRecord ignores conflictCheckRecord: null and caller conflictCheckStatus, preserves Referred status across two-save bypass attempts, and derives conflictCheckStatus from the server record', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    try {
      // Round-trip check: conflictStatusPillFromLegacy(legacyConflictStatusFromRecord(r)) returns r.status for every status
      const roundTripCases = [
        { status: 'Cleared' as const, outcomeLabel: 'Cleared by fee earner' as const },
        {
          status: 'Approved' as const,
          outcomeLabel: 'Approved by Risk & Compliance' as const,
        },
        {
          status: 'Approved' as const,
          outcomeLabel: 'Approved with conditions' as const,
        },
        {
          status: 'Declined' as const,
          outcomeLabel: 'Declined by Risk & Compliance' as const,
        },
        {
          status: 'Referred' as const,
          outcomeLabel: 'Referred to risk for review' as const,
        },
        { status: 'In progress' as const, outcomeLabel: 'Pending' as const },
        { status: 'Not started' as const, outcomeLabel: 'Pending' as const },
      ];
      for (const c of roundTripCases) {
        expect(
          conflictStatusPillFromLegacy(legacyConflictStatusFromRecord(c)),
        ).toBe(c.status);
      }

      const store = loadCommittedSeedStore();
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      const feeEarner = store.people.find((p) => p.id === 'P-000002')!;
      const riskOfficer = store.people.find(
        (p) => p.isEmployee && (p.roles ?? []).includes('risk_compliance'),
      )!;
      const prospectiveStatusId = store.values.find(
        (v) =>
          v.listKey === 'matter_status' &&
          v.label === 'Prospective / Enquiry',
      )!.id;
      const activeStatusId = store.values.find(
        (v) => v.listKey === 'matter_status' && v.label === 'Active',
      )!.id;

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const makeSession = (
        person: typeof partner,
        roles: string[],
        email: string,
      ) => {
        const cookie = createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid: person.entraObjectId ?? `00000000-0000-4000-8000-${person.id}`,
          tid: '11111111-2222-3333-4444-000000000000',
          sub: person.id,
          email,
          displayName: `${person.firstName} ${person.surname}`,
          entraRoles: roles,
          mappedRoles: roles,
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        });
        return {
          personId: person.id,
          tenantId: 'not-a-law-firm',
          tokenRoles: roles,
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: verifySignedEntraSessionCookie(cookie)!,
        };
      };

      const feeEarnerSession = makeSession(
        feeEarner,
        feeEarner.roles ?? ['fee_earner'],
        'fee-earner-r185@notalawfirm.example',
      );
      const riskSession = makeSession(
        riskOfficer,
        riskOfficer.roles ?? ['risk_compliance'],
        'risk-r185@notalawfirm.example',
      );

      // 1. Legacy matter M-000006: simulate a legacy record without conflictCheckRecord; Save 1 with no saveMode, conflictCheckRecord: null, and conflictCheckStatus: 'Clear' keeps stored record Referred and conflictCheckStatus as 'Pending conflict review'; Save 2 (submit_cleared) is refused with errors.conflict
      const fixtureM6 = store.matters.find((m) => m.id === 'M-000006')!;
      expect(fixtureM6.conflictCheckRecord?.status).toBe('Referred');
      expect(fixtureM6.conflictCheckStatus).toBe(
        'Potential conflict — escalated',
      );
      delete fixtureM6.conflictCheckRecord;
      const savedFixtureM6 = await getMatterRepository().putMatter(
        testTenantCtx(partner.id),
        fixtureM6,
        { expectedRowVersion: null },
      );
      fixtureM6.rowVersion = savedFixtureM6.rowVersion;

      const m6Save1Res = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...fixtureM6,
              feeEstimateGbp: 10000,
              agreedFeeCapGbp: 10000,
              conflictCheckStatus: 'Clear',
              conflictCheckRecord: null,
            } as unknown as Parameters<typeof saveMatterRecord>[0],
            {
              id: fixtureM6.id,
              byId: feeEarner.id,
              estimateChangeReason: 'Updated estimate for R185 legacy conflict test.',
            },
          ),
      );
      expect(m6Save1Res.errors).toBeUndefined();
      expect(m6Save1Res.matter?.conflictCheckRecord?.status).toBe('Referred');
      expect(m6Save1Res.matter?.conflictCheckStatus).toBe(
        'Pending conflict review',
      );
      expect(m6Save1Res.matter?.matterStatusId).toBe(prospectiveStatusId);

      const m6Save2Res = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...m6Save1Res.matter!,
            },
            {
              id: fixtureM6.id,
              byId: feeEarner.id,
              saveMode: 'submit_cleared',
            },
          ),
      );
      expect(m6Save2Res.matter).toBeNull();
      expect(m6Save2Res.errors?.conflict).toMatch(
        /referred to Risk.*Only Risk & Compliance can clear or approve/i,
      );
      expect(
        (
          await getMatterRepository().getMatterById<import('@/domain/types').Matter>(
            testTenantCtx(partner.id),
            fixtureM6.id,
          )
        )?.conflictCheckRecord?.status,
      ).toBe('Referred');

      // 2. Newly referred matter: two-save bypass attempt (conflictCheckRecord: null + conflictCheckStatus: 'Clear', then submit_cleared) is refused
      const baseMatter = store.matters.find((m) => m.id === 'M-000001')!;
      const referNewRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R185 Newly Referred Matter',
              clientId: baseMatter.clientId,
              practiceAreaId: baseMatter.practiceAreaId,
              workTypeSubcategoryId: baseMatter.workTypeSubcategoryId,
              responsiblePartnerId: partner.id,
              supervisingPartnerId: partner.id,
              leadFeeEarnerId: feeEarner.id,
              feeEstimateGbp: 10000,
              agreedFeeCapGbp: 10000,
              parties: [],
            },
            { byId: feeEarner.id, saveMode: 'submit_referred' },
          ),
      );
      expect(referNewRes.errors).toBeUndefined();
      const referredId = referNewRes.matter!.id;
      expect(referNewRes.matter?.conflictCheckRecord?.status).toBe('Referred');
      expect(referNewRes.matter?.conflictCheckStatus).toBe(
        'Pending conflict review',
      );

      const newRefSave1 = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...referNewRes.matter!,
              conflictCheckStatus: 'Clear',
              conflictCheckRecord: null,
            } as unknown as Parameters<typeof saveMatterRecord>[0],
            { id: referredId, byId: feeEarner.id },
          ),
      );
      expect(newRefSave1.errors).toBeUndefined();
      expect(newRefSave1.matter?.conflictCheckRecord?.status).toBe('Referred');
      expect(newRefSave1.matter?.conflictCheckStatus).toBe(
        'Pending conflict review',
      );

      const newRefSave2 = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...newRefSave1.matter!,
            },
            {
              id: referredId,
              byId: feeEarner.id,
              saveMode: 'submit_cleared',
            },
          ),
      );
      expect(newRefSave2.matter).toBeNull();
      expect(newRefSave2.errors?.conflict).toMatch(
        /referred to Risk.*Only Risk & Compliance can clear or approve/i,
      );

      // 3. Forged Risk approval: saving with conflictCheckStatus: 'Approved with conditions' and conflictCheckRecord: null keeps the stored record as Referred, and a later plain save with matterStatusId: Active is refused
      const forgedApprovalSave1 = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...newRefSave1.matter!,
              conflictCheckStatus: 'Approved with conditions',
              conflictCheckRecord: null,
            } as unknown as Parameters<typeof saveMatterRecord>[0],
            { id: referredId, byId: feeEarner.id },
          ),
      );
      expect(forgedApprovalSave1.errors).toBeUndefined();
      expect(forgedApprovalSave1.matter?.conflictCheckRecord?.status).toBe(
        'Referred',
      );
      expect(
        forgedApprovalSave1.matter?.conflictCheckRecord?.outcomeLabel,
      ).toBe('Referred to risk for review');
      expect(forgedApprovalSave1.matter?.conflictCheckStatus).toBe(
        'Pending conflict review',
      );

      const forgedApprovalSave2 = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...forgedApprovalSave1.matter!,
              matterStatusId: activeStatusId,
            },
            { id: referredId, byId: feeEarner.id },
          ),
      );
      expect(forgedApprovalSave2.matter).toBeNull();
      expect(forgedApprovalSave2.errors?.conflict).toMatch(
        /cannot open until its conflict check is cleared or approved by Risk/i,
      );
      expect(
        (
          await getMatterRepository().getMatterById(
            testTenantCtx(partner.id),
            referredId,
          )
        )?.matterStatusId,
      ).toBe(prospectiveStatusId);

      // 4. After a Risk user records Approved through updateMatterConflictRecord, matter.conflictCheckStatus is set to match, and the fee earner can then open the matter
      const riskApproveWithConditions = await runWithActiveActorSession(
        riskSession,
        async () =>
          updateMatterConflictRecord(
            fixtureM6.id,
            {
              ...m6Save1Res.matter!.conflictCheckRecord!,
              status: 'Approved',
              outcomeLabel: 'Approved with conditions',
            },
            riskOfficer.id,
          ),
      );
      expect(riskApproveWithConditions.errors).toBeUndefined();
      expect(
        riskApproveWithConditions.matter?.conflictCheckRecord?.status,
      ).toBe('Approved');
      expect(riskApproveWithConditions.matter?.conflictCheckStatus).toBe(
        'Approved with conditions',
      );

      const cddSetup = await runAsTestActor(riskOfficer.id, async () => {
        const started = await startOrLoadClientCddRecord(
          {
            subjectType: 'organisation',
            subjectId: fixtureM6.clientId,
            createIfMissing: true,
          },
          riskOfficer.id,
        );
        if (!started.ok) {
          throw new Error(`Could not start CDD for R185: ${started.message}`);
        }
        if (started.summary.status !== 'recorded' && started.summary.recordId) {
          await recordManualSanctionsPepRecord(
            {
              subjectType: 'organisation',
              subjectId: fixtureM6.clientId,
              outcome: 'clear',
              screeningScope: 'Entity and controllers screened (R185 fixture)',
              referenceCode: 'R185-PEP',
            },
            riskOfficer.id,
          );
          for (const item of started.summary.checklistItems) {
            if (item.required && item.status !== 'recorded') {
              const upd = await recordCddChecklistItemRecord(
                {
                  recordId: started.summary.recordId,
                  itemKey: item.itemKey,
                  status: 'recorded',
                  note: 'Completed for R185 test fixture',
                  ...(item.itemKey === 'identity_verification'
                    ? {
                        linkManualIdentityCheck: {
                          verificationMethod: 'Certificate of incorporation',
                          outcome: 'verified',
                          referenceCode: 'R185-ID',
                        },
                      }
                    : {}),
                },
                riskOfficer.id,
              );
              if (!upd.ok) {
                throw new Error(`Could not record CDD item ${item.itemKey}: ${upd.message}`);
              }
            }
          }
          const completed = await completeClientCddRecord(
            {
              recordId: started.summary.recordId,
              manualSummaryNote: 'Completed for R185 fixture',
            },
            riskOfficer.id,
          );
          if (!completed.ok) {
            throw new Error(`Could not complete CDD for R185: ${completed.message}`);
          }
        }
        return true;
      });
      expect(cddSetup).toBe(true);

      const feeEarnerOpenM6Res = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...riskApproveWithConditions.matter!,
            },
            {
              id: fixtureM6.id,
              byId: feeEarner.id,
              saveMode: 'submit_cleared',
            },
          ),
      );
      expect(feeEarnerOpenM6Res.errors).toBeUndefined();
      expect(feeEarnerOpenM6Res.matter).not.toBeNull();
      expect(feeEarnerOpenM6Res.matter?.matterStatusId).not.toBe(
        prospectiveStatusId,
      );
      expect(
        feeEarnerOpenM6Res.matter?.conflictCheckRecord?.status,
      ).toBe('Approved');
      expect(feeEarnerOpenM6Res.matter?.conflictCheckStatus).toBe(
        'Approved with conditions',
      );
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R186: an open matter cannot be moved back to Prospective or saved as a draft, and submit_referred + Risk approval preserve open status and matterOpeningSnapshot', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const store = loadCommittedSeedStore();
    const feeEarner = store.people.find((p) => p.id === 'P-000002')!;
    const riskOfficer = store.people.find(
      (p) => p.isEmployee && (p.roles ?? []).includes('risk_compliance'),
    )!;
    expect(feeEarner).toBeDefined();
    expect(riskOfficer).toBeDefined();

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const makeSession = (
      person: typeof feeEarner,
      roles: string[],
      email: string,
    ) => {
      const cookie = createSignedEntraSessionCookie({
        personId: person.id,
        tenantId: 'not-a-law-firm',
        oid: person.entraObjectId ?? `00000000-0000-4000-8000-${person.id}`,
        tid: '11111111-2222-3333-4444-000000000000',
        sub: person.id,
        email,
        displayName: `${person.firstName} ${person.surname}`,
        entraRoles: roles,
        mappedRoles: roles,
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: nowIso,
        expiresAt,
      });
      return {
        personId: person.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: roles,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(cookie)!,
      };
    };

    const feeEarnerSession = makeSession(
      feeEarner,
      feeEarner.roles ?? ['fee_earner'],
      'fee-earner-r186@notalawfirm.example',
    );
    const riskSession = makeSession(
      riskOfficer,
      riskOfficer.roles ?? ['risk_compliance'],
      'risk-r186@notalawfirm.example',
    );

    const activeStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.label === 'Active',
    )!.id;
    const prospectiveStatusId = store.values.find(
      (v) =>
        v.listKey === 'matter_status' && v.label === 'Prospective / Enquiry',
    )!.id;

    try {
      // 1. Existing open matters M-000003 and M-000001 straight from the fixture
      for (const openMatterId of ['M-000003', 'M-000001'] as const) {
        const fixtureOpen = structuredClone(
          loadCommittedSeedStore().matters.find((m) => m.id === openMatterId)!,
        );
        expect(fixtureOpen).toBeDefined();
        expect(fixtureOpen.matterStatusId).toBe(activeStatusId);
        const originalMatterNumber = fixtureOpen.matterNumber;

        // (a) draft save on an open matter is refused and leaves the matter Active
        const draftSaveRes = await runWithActiveActorSession(
          feeEarnerSession,
          async () =>
            saveMatterRecord(
              { ...fixtureOpen },
              {
                id: openMatterId,
                byId: feeEarner.id,
                saveMode: 'draft',
              },
            ),
        );
        expect(draftSaveRes.matter).toBeNull();
        expect(draftSaveRes.errors?.form).toMatch(
          /opened, so it can no longer be saved as a draft/i,
        );
        const afterDraftAttempt = loadCommittedSeedStore().matters.find(
          (m) => m.id === openMatterId,
        )!;
        expect(afterDraftAttempt.matterStatusId).toBe(activeStatusId);
        expect(afterDraftAttempt.matterNumber).toBe(originalMatterNumber);

        // (b) plain save with matterStatusId set to Prospective is refused and leaves the matter Active
        const prospectiveSaveRes = await runWithActiveActorSession(
          feeEarnerSession,
          async () =>
            saveMatterRecord(
              {
                ...fixtureOpen,
                matterStatusId: prospectiveStatusId,
              },
              {
                id: openMatterId,
                byId: feeEarner.id,
              },
            ),
        );
        expect(prospectiveSaveRes.matter).toBeNull();
        expect(prospectiveSaveRes.errors?.matterStatusId).toMatch(
          /open matter cannot be moved back to Prospective/i,
        );
        const afterProspectiveAttempt = loadCommittedSeedStore().matters.find(
          (m) => m.id === openMatterId,
        )!;
        expect(afterProspectiveAttempt.matterStatusId).toBe(activeStatusId);
        expect(afterProspectiveAttempt.matterNumber).toBe(originalMatterNumber);

        // (c) submit_referred save on an open matter succeeds, records Referred, and keeps the matter Active
        const referSaveRes = await runWithActiveActorSession(
          feeEarnerSession,
          async () =>
            saveMatterRecord(
              { ...fixtureOpen },
              {
                id: openMatterId,
                byId: feeEarner.id,
                saveMode: 'submit_referred',
              },
            ),
        );
        expect(referSaveRes.errors).toBeUndefined();
        expect(referSaveRes.matter).not.toBeNull();
        expect(referSaveRes.matter?.matterStatusId).toBe(activeStatusId);
        expect(referSaveRes.matter?.matterNumber).toBe(originalMatterNumber);
        expect(referSaveRes.matter?.conflictCheckRecord?.status).toBe(
          'Referred',
        );
        expect(referSaveRes.matter?.conflictCheckStatus).toBe(
          'Pending conflict review',
        );

        const snapshotBeforeRiskApproval = structuredClone(
          referSaveRes.matter?.fieldValues?.['matterOpeningSnapshot'],
        );
        expect(snapshotBeforeRiskApproval).toBeDefined();

        // (d) Risk user approves through updateMatterConflictRecord; matter stays Active and matterOpeningSnapshot is unchanged
        const riskApproveRes = await runWithActiveActorSession(riskSession, async () =>
          updateMatterConflictRecord(
            openMatterId,
            {
              ...referSaveRes.matter!.conflictCheckRecord!,
              status: 'Approved',
              outcomeLabel: 'Approved by Risk & Compliance',
            },
            riskOfficer.id,
          ),
        );
        expect(riskApproveRes.errors).toBeUndefined();
        expect(riskApproveRes.matter).not.toBeNull();
        expect(riskApproveRes.matter?.matterStatusId).toBe(activeStatusId);
        expect(riskApproveRes.matter?.conflictCheckRecord?.status).toBe(
          'Approved',
        );
        expect(riskApproveRes.matter?.conflictCheckStatus).toBe(
          'Approved by Risk & Compliance',
        );
        expect(
          riskApproveRes.matter?.fieldValues?.['matterOpeningSnapshot'],
        ).toEqual(snapshotBeforeRiskApproval);
      }

      // 2. Newly created and opened matter also refuses draft and Prospective saves and preserves status/snapshot on referral + Risk approval
      const templateOpen = loadCommittedSeedStore().matters.find(
        (m) => m.id === 'M-000001',
      )!;
      const newOpenedRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R186 Newly Opened Matter',
              clientId: templateOpen.clientId,
              practiceAreaId: templateOpen.practiceAreaId,
              workTypeSubcategoryId: templateOpen.workTypeSubcategoryId,
              responsiblePartnerId: templateOpen.responsiblePartnerId,
              supervisingPartnerId: templateOpen.supervisingPartnerId,
              leadFeeEarnerId: feeEarner.id,
              feeEstimateGbp: 5000,
              matterStatusId: activeStatusId,
              conflictCheckRecord: {
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
                declarationConfirmed: true,
                reviewerMessage: '',
                lastRunAtDisplay: '19 Nov 2026',
                lastRunById: feeEarner.id,
                lastRunByName: `${feeEarner.firstName} ${feeEarner.surname}`,
                submittedAtDisplay: '19 Nov 2026',
                submittedById: feeEarner.id,
                submittedByName: `${feeEarner.firstName} ${feeEarner.surname}`,
                approvedAtDisplay: null,
                approvedById: null,
                approvedByName: null,
                parties: [],
                matches: [],
                comments: [],
                runs: [],
              },
            },
            {
              byId: feeEarner.id,
              saveMode: 'submit_cleared',
            },
          ),
      );
      expect(newOpenedRes.errors).toBeUndefined();
      expect(newOpenedRes.matter).not.toBeNull();
      const newOpenId = newOpenedRes.matter!.id;
      const initialOpenedSnapshot = structuredClone(
        newOpenedRes.matter!.fieldValues?.['matterOpeningSnapshot'],
      );
      expect(initialOpenedSnapshot).toBeDefined();

      const newDraftAttempt = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            { ...newOpenedRes.matter! },
            { id: newOpenId, byId: feeEarner.id, saveMode: 'draft' },
          ),
      );
      expect(newDraftAttempt.matter).toBeNull();
      expect(newDraftAttempt.errors?.form).toMatch(
        /opened, so it can no longer be saved as a draft/i,
      );

      const newProspectiveAttempt = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...newOpenedRes.matter!,
              matterStatusId: prospectiveStatusId,
            },
            { id: newOpenId, byId: feeEarner.id },
          ),
      );
      expect(newProspectiveAttempt.matter).toBeNull();
      expect(newProspectiveAttempt.errors?.matterStatusId).toMatch(
        /open matter cannot be moved back to Prospective/i,
      );

      const newReferRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            { ...newOpenedRes.matter! },
            { id: newOpenId, byId: feeEarner.id, saveMode: 'submit_referred' },
          ),
      );
      expect(newReferRes.errors).toBeUndefined();
      expect(newReferRes.matter?.matterStatusId).not.toBe(prospectiveStatusId);
      expect(newReferRes.matter?.conflictCheckRecord?.status).toBe('Referred');
      expect(
        newReferRes.matter?.fieldValues?.['matterOpeningSnapshot'],
      ).toEqual(initialOpenedSnapshot);

      const newRiskApproveRes = await runWithActiveActorSession(riskSession, async () =>
        updateMatterConflictRecord(
          newOpenId,
          {
            ...newReferRes.matter!.conflictCheckRecord!,
            status: 'Approved',
            outcomeLabel: 'Approved by Risk & Compliance',
          },
          riskOfficer.id,
        ),
      );
      expect(newRiskApproveRes.errors).toBeUndefined();
      expect(newRiskApproveRes.matter?.conflictCheckRecord?.status).toBe(
        'Approved',
      );
      expect(
        newRiskApproveRes.matter?.fieldValues?.['matterOpeningSnapshot'],
      ).toEqual(initialOpenedSnapshot);
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R187: a fee earner cannot set an open matter conflict check back to In progress or Not started via saveMatterRecord or updateMatterConflictRecord, while submit_referred still records Referred and keeps the matter Active', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const store = loadCommittedSeedStore();
    const feeEarner = store.people.find((p) => p.id === 'P-000002')!;
    expect(feeEarner).toBeDefined();

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const cookie = createSignedEntraSessionCookie({
      personId: feeEarner.id,
      tenantId: 'not-a-law-firm',
      oid: feeEarner.entraObjectId ?? `00000000-0000-4000-8000-${feeEarner.id}`,
      tid: '11111111-2222-3333-4444-000000000000',
      sub: feeEarner.id,
      email: 'fee-earner-r187@notalawfirm.example',
      displayName: `${feeEarner.firstName} ${feeEarner.surname}`,
      entraRoles: feeEarner.roles ?? ['fee_earner'],
      mappedRoles: feeEarner.roles ?? ['fee_earner'],
      entraGroups: [],
      mfaVerified: true,
      amr: ['pwd', 'mfa'],
      authenticatedAt: nowIso,
      expiresAt,
    });
    const feeEarnerSession = {
      personId: feeEarner.id,
      tenantId: 'not-a-law-firm',
      tokenRoles: feeEarner.roles ?? ['fee_earner'],
      expiresAtMs: Date.parse(expiresAt),
      verifiedSession: verifySignedEntraSessionCookie(cookie)!,
    };

    const activeStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.label === 'Active',
    )!.id;

    try {
      for (const openMatterId of ['M-000005', 'M-000003'] as const) {
        const fixtureOpen = structuredClone(
          loadCommittedSeedStore().matters.find((m) => m.id === openMatterId)!,
        );
        expect(fixtureOpen).toBeDefined();
        expect(fixtureOpen.matterStatusId).toBe(activeStatusId);

        // Save 1: plain save backfills conflictCheckRecord as Cleared
        const save1Res = await runWithActiveActorSession(
          feeEarnerSession,
          async () =>
            saveMatterRecord(
              { ...fixtureOpen },
              { id: openMatterId, byId: feeEarner.id },
            ),
        );
        expect(save1Res.errors).toBeUndefined();
        expect(save1Res.matter).not.toBeNull();
        expect(save1Res.matter?.matterStatusId).toBe(activeStatusId);
        expect(save1Res.matter?.conflictCheckRecord?.status).toBe('Cleared');
        expect(save1Res.matter?.conflictCheckRecord?.outcomeLabel).toBe(
          'Cleared by fee earner',
        );
        expect(save1Res.matter?.conflictCheckStatus).toBe('Clear');

        // Save 2a: plain save attempting to set conflictCheckRecord.status back to 'In progress' / 'Pending'
        const saveInProgressRes = await runWithActiveActorSession(
          feeEarnerSession,
          async () =>
            saveMatterRecord(
              {
                ...save1Res.matter!,
                conflictCheckRecord: {
                  ...save1Res.matter!.conflictCheckRecord!,
                  status: 'In progress',
                  outcomeLabel: 'Pending',
                },
              },
              { id: openMatterId, byId: feeEarner.id },
            ),
        );
        expect(saveInProgressRes.errors).toBeUndefined();
        expect(saveInProgressRes.matter).not.toBeNull();
        expect(saveInProgressRes.matter?.matterStatusId).toBe(activeStatusId);
        expect(saveInProgressRes.matter?.conflictCheckRecord?.status).toBe(
          'Cleared',
        );
        expect(
          saveInProgressRes.matter?.conflictCheckRecord?.outcomeLabel,
        ).toBe('Cleared by fee earner');
        expect(saveInProgressRes.matter?.conflictCheckStatus).toBe('Clear');

        // Save 2b: repeat with 'Not started' / 'Pending'
        const saveNotStartedRes = await runWithActiveActorSession(
          feeEarnerSession,
          async () =>
            saveMatterRecord(
              {
                ...saveInProgressRes.matter!,
                conflictCheckRecord: {
                  ...saveInProgressRes.matter!.conflictCheckRecord!,
                  status: 'Not started',
                  outcomeLabel: 'Pending',
                },
              },
              { id: openMatterId, byId: feeEarner.id },
            ),
        );
        expect(saveNotStartedRes.errors).toBeUndefined();
        expect(saveNotStartedRes.matter).not.toBeNull();
        expect(saveNotStartedRes.matter?.matterStatusId).toBe(activeStatusId);
        expect(saveNotStartedRes.matter?.conflictCheckRecord?.status).toBe(
          'Cleared',
        );
        expect(
          saveNotStartedRes.matter?.conflictCheckRecord?.outcomeLabel,
        ).toBe('Cleared by fee earner');
        expect(saveNotStartedRes.matter?.conflictCheckStatus).toBe('Clear');

        // Direct updateMatterConflictRecord attempt to reset to 'In progress' or 'Not started' is refused with errors.conflict
        for (const resetStatus of ['In progress', 'Not started'] as const) {
          const updateResetRes = await runWithActiveActorSession(
            feeEarnerSession,
            async () =>
              updateMatterConflictRecord(
                openMatterId,
                {
                  ...save1Res.matter!.conflictCheckRecord!,
                  status: resetStatus,
                  outcomeLabel: 'Pending',
                },
                feeEarner.id,
              ),
          );
          expect(updateResetRes.matter).toBeNull();
          expect(updateResetRes.errors?.conflict).toMatch(
            /opened.*cannot be reset.*referred to Risk/i,
          );
          const storedAfterResetAttempt = (await getMatterRepository().getMatterById<import('@/domain/types').Matter>(
            testTenantCtx(feeEarner.id),
            openMatterId,
          ))!;
          expect(storedAfterResetAttempt.conflictCheckRecord?.status).toBe(
            'Cleared',
          );
          expect(storedAfterResetAttempt.conflictCheckStatus).toBe('Clear');
        }

        // submit_referred on the open matter still gives Referred and keeps the matter Active
        const referRes = await runWithActiveActorSession(
          feeEarnerSession,
          async () =>
            saveMatterRecord(
              {
                ...saveNotStartedRes.matter!,
                conflictCheckRecord: {
                  ...saveNotStartedRes.matter!.conflictCheckRecord!,
                  status: 'Referred',
                  outcomeLabel: 'Referred to risk for review',
                },
              },
              {
                id: openMatterId,
                byId: feeEarner.id,
                saveMode: 'submit_referred',
              },
            ),
        );
        expect(referRes.errors).toBeUndefined();
        expect(referRes.matter).not.toBeNull();
        expect(referRes.matter?.matterStatusId).toBe(activeStatusId);
        expect(referRes.matter?.conflictCheckRecord?.status).toBe('Referred');
        expect(referRes.matter?.conflictCheckRecord?.outcomeLabel).toBe(
          'Referred to risk for review',
        );
        expect(referRes.matter?.conflictCheckStatus).toBe(
          'Pending conflict review',
        );
      }
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R189: buildServerConflictCheckRecord derives outcomeLabel from the final status for fee earners without risk:view', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const store = loadCommittedSeedStore();
    const feeEarner = store.people.find((p) => p.id === 'P-000002')!;
    const templateMatter = store.matters.find((m) => m.id === 'M-000001')!;
    expect(feeEarner).toBeDefined();
    expect(templateMatter).toBeDefined();

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const cookie = createSignedEntraSessionCookie({
      personId: feeEarner.id,
      tenantId: 'not-a-law-firm',
      oid: feeEarner.entraObjectId ?? `00000000-0000-4000-8000-${feeEarner.id}`,
      tid: '11111111-2222-3333-4444-000000000000',
      sub: feeEarner.id,
      email: 'fee-earner-r189@notalawfirm.example',
      displayName: `${feeEarner.firstName} ${feeEarner.surname}`,
      entraRoles: feeEarner.roles ?? ['fee_earner'],
      mappedRoles: feeEarner.roles ?? ['fee_earner'],
      entraGroups: [],
      mfaVerified: true,
      amr: ['pwd', 'mfa'],
      authenticatedAt: nowIso,
      expiresAt,
    });
    const feeEarnerSession = {
      personId: feeEarner.id,
      tenantId: 'not-a-law-firm',
      tokenRoles: feeEarner.roles ?? ['fee_earner'],
      expiresAtMs: Date.parse(expiresAt),
      verifiedSession: verifySignedEntraSessionCookie(cookie)!,
    };

    try {
      // 1. Probe E2: new matter saved as a draft, then submit_cleared with the draft's outcomeLabel: 'Pending' (and status 'Cleared' + outcomeLabel: 'Pending') stores 'Cleared by fee earner'
      const draftRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R189 Draft Then Submit Cleared Matter',
              clientId: templateMatter.clientId,
              practiceAreaId: templateMatter.practiceAreaId,
              workTypeSubcategoryId: templateMatter.workTypeSubcategoryId,
              responsiblePartnerId: templateMatter.responsiblePartnerId,
              supervisingPartnerId: templateMatter.supervisingPartnerId,
              leadFeeEarnerId: feeEarner.id,
              feeEstimateGbp: 4500,
              conflictCheckRecord: {
                status: 'In progress',
                outcomeLabel: 'Pending',
                declarationConfirmed: false,
                reviewerMessage: '',
                lastRunAtDisplay: '19 Nov 2026',
                lastRunById: feeEarner.id,
                lastRunByName: `${feeEarner.firstName} ${feeEarner.surname}`,
                submittedAtDisplay: null,
                submittedById: null,
                submittedByName: null,
                approvedAtDisplay: null,
                approvedById: null,
                approvedByName: null,
                parties: [],
                matches: [],
                comments: [],
                runs: [],
              },
            },
            { byId: feeEarner.id, saveMode: 'draft' },
          ),
      );
      expect(draftRes.errors).toBeUndefined();
      expect(draftRes.matter?.conflictCheckRecord?.status).toBe('In progress');
      expect(draftRes.matter?.conflictCheckRecord?.outcomeLabel).toBe(
        'Pending',
      );

      const submitClearedFromDraftRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...draftRes.matter!,
              conflictCheckRecord: {
                ...draftRes.matter!.conflictCheckRecord!,
                status: 'Cleared',
                outcomeLabel: 'Pending',
              },
            },
            {
              id: draftRes.matter!.id,
              byId: feeEarner.id,
              saveMode: 'submit_cleared',
            },
          ),
      );
      expect(submitClearedFromDraftRes.errors).toBeUndefined();
      expect(
        submitClearedFromDraftRes.matter?.conflictCheckRecord?.status,
      ).toBe('Cleared');
      expect(
        submitClearedFromDraftRes.matter?.conflictCheckRecord?.outcomeLabel,
      ).toBe('Cleared by fee earner');

      // 2. Fee earner plain save with status: 'Referred' and outcomeLabel: 'Cleared by fee earner' stores 'Referred to risk for review'
      const referredMismatchRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              title: 'R189 Referred Outcome Mismatch Matter',
              clientId: templateMatter.clientId,
              practiceAreaId: templateMatter.practiceAreaId,
              workTypeSubcategoryId: templateMatter.workTypeSubcategoryId,
              responsiblePartnerId: templateMatter.responsiblePartnerId,
              supervisingPartnerId: templateMatter.supervisingPartnerId,
              leadFeeEarnerId: feeEarner.id,
              feeEstimateGbp: 4500,
              conflictCheckRecord: {
                status: 'In progress',
                outcomeLabel: 'Pending',
                declarationConfirmed: false,
                reviewerMessage: '',
                lastRunAtDisplay: '19 Nov 2026',
                lastRunById: feeEarner.id,
                lastRunByName: `${feeEarner.firstName} ${feeEarner.surname}`,
                submittedAtDisplay: null,
                submittedById: null,
                submittedByName: null,
                approvedAtDisplay: null,
                approvedById: null,
                approvedByName: null,
                parties: [],
                matches: [],
                comments: [],
                runs: [],
              },
            },
            { byId: feeEarner.id, saveMode: 'draft' },
          ),
      );
      expect(referredMismatchRes.errors).toBeUndefined();
      const plainSaveReferredRes = await runWithActiveActorSession(
        feeEarnerSession,
        async () =>
          saveMatterRecord(
            {
              ...referredMismatchRes.matter!,
              conflictCheckRecord: {
                ...referredMismatchRes.matter!.conflictCheckRecord!,
                status: 'Referred',
                outcomeLabel: 'Cleared by fee earner',
              },
            },
            {
              id: referredMismatchRes.matter!.id,
              byId: feeEarner.id,
            },
          ),
      );
      expect(plainSaveReferredRes.errors).toBeUndefined();
      expect(plainSaveReferredRes.matter?.conflictCheckRecord?.status).toBe(
        'Referred',
      );
      expect(
        plainSaveReferredRes.matter?.conflictCheckRecord?.outcomeLabel,
      ).toBe('Referred to risk for review');
    } finally {
      setTestEntraSessionOverride(undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

});
