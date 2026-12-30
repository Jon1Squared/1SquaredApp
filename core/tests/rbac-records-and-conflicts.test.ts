import {
  describe,
  expect,
  it,
  beforeEach,
} from 'vitest';
import {
  AuthorisationError,
  clearPermissionRequestCache,
  collectBarrierTargetKeysForRecords,
  createViewerBarrierContextInternal,
  evaluateBarriersListForViewer,
  resolveTenantFromVerifiedToken,
  toBarrierTargetKey,
  type InformationBarrierRecord,
} from '../src/index';
import { createDefaultEmploymentRecord, findRecordsOwnedByLeavers } from '../../src/domain/employment';
import { canPersonAccessMatter, runWithActiveActorSession } from '../../src/server/rbacRuntime';
import { loadCommittedSeedStore } from '../../src/seed/seedSnapshot';
import {
  addNoteToRecord,
  addTaskCommentRecord,
  anonymiseExpiredEnquiries,
  approveSignOff,
  assignEnquiryRecord,
  closeEnquiryRecord,
  createOrUpdateLink,
  deleteLink,
  discussSignOff,
  dismissDuplicateMatch,
  executeMerge,
  getIntakeQuoteRepository,
  getMatterRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  logEnquiryContactRecord,
  logQuoteFollowUpRecord,
  markQuoteSentOfflineRecord,
  prepareEnquiryConversion,
  prepareQuoteConversionRecord,
  reassignLeaverOwnedRecords,
  recordQuoteOutcomeRecord,
  remindTeamLeadOverdueCompliance,
  reopenEnquiryRecord,
  resetAllDemoData,
  reviseQuoteRecord,
  saveEnquiryRecord,
  saveMatterRecord,
  saveOrganisationRecord,
  savePersonRecord,
  saveQuoteRecord,
  saveTaskRecord,
  sendEnquiryEmailRecord,
  withPageActor,
} from '../../src/server/services';
import {
  loadEnquiriesListPageData,
  loadEnquiryDetailPageData,
  loadQuoteDetailPageData,
  loadShellContext,
  loadTaskDetailPageData,
  loadTasksListPageData,
} from '../../src/server/pageLoaders';
import { flushDocumentLifecycleSyncForTesting, getRepositorySingleton, retryMatterDocumentProvisioning } from '../../src/server/documentStoreServices';
import { auditEntriesWrittenSince, runAsTestActor } from '../../src/server/testSupport/auditTestSupport';
import { createSignedEntraSessionCookie, setTestEntraSessionOverride, verifySignedEntraSessionCookie } from '../../src/server/entraAuth';
import {
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  getPmsRepository,
  setActiveTenantConfigForTesting,
} from '../../src/platform/tenantRuntime';
import {
  addChoiceValueAction,
  clearAllDataAction,
  createMatterStageGroupAction,
  createRecordFromPmsAction,
  deleteMatterPartyCapacityAction,
  deleteMatterPartyRelationshipAction,
  linkPmsRecordAction,
  prepareEnquiryConversionAction,
  prepareQuoteConversionAction,
  reorderChoiceValueAction,
  reorderCustomFieldAction,
  reorderMatterPartyRelationshipAction,
  rerunAutomaticPmsMatchingAction,
  resetDemoDataAction,
  saveCustomFieldAction,
  saveEnquirySettingsAction,
  saveMatterCostsConfigAction,
  saveOrganisationAction,
  savePersonAction,
  saveMatterPartyCapacityAction,
  saveMatterPartyRelationshipAction,
  saveOrgStructureAction,
  saveTaskSettingsAction,
  saveTeamAction,
  syncMatterCostsRatesFromPmsAction,
  unlinkPmsRecordAction,
  updateChoiceValueAction,
  updateWorkTypeProfilesAction,
} from '../../src/app/actions';
import crypto from 'node:crypto';
import { isActionDenied } from '../../src/domain/actionResult';
import {
  buildEffectiveConflictParties,
  CONFLICT_SEARCHED_SOURCES,
  formatConversionConflictWarningsNotice,
  normaliseConversionConflictWarnings,
  searchMatterConflicts,
} from '../../src/domain/matterConflicts';
import { computeEnquiryConflictSnapshot, detectPreliminaryConflicts, runEnquiryConflictSearch } from '../../src/domain/enquiries';
import { canActorAccessMatterRecord } from '../src/domain/document-generation/permissions';
import type { Matter, Person, Task } from '../../src/domain/types';
import { testDataResetContext } from '../../src/test/testTenantContexts';
import { createRbacAuditTracker } from './rbacTestSupport';

describe('Central Configuration-Driven RBAC (ADR-0010 .. ADR-0016)', () => {
  const rbacAuditTracker = createRbacAuditTracker();
  const auditSinceTestStart = () => rbacAuditTracker.auditSinceTestStart();
  beforeEach(() => {
    clearPermissionRequestCache();
    rbacAuditTracker.reset();
  });

  describe('12. Slice S0-03: Destructive Actions, Sign-Off Approvals, Enquiry Anonymisation (B3), Person Save (B11) & Ethical Walls (B12)', () => {
    beforeEach(async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      setTestEntraSessionOverride(undefined);
      setActiveTenantConfigForTesting(null);
    });

    it('1a. resetDemoDataAction and clearAllDataAction enforce admin:data_reset (admin only + MFA + non-live) and write data-reset / data-cleared audit entries', async () => {
      try {
        // Managing partner (P-000038) has admin:access, but NOT admin:data_reset
        setTestEntraSessionOverride({
          personId: 'P-000038',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000038',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000038',
          email: 'gethin.lloyd@notalawfirm.example',
          displayName: 'Gethin Lloyd',
          entraRoles: ['managing_partner'],
          mappedRoles: ['managing_partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const mpReset = await resetDemoDataAction();
        expect(isActionDenied(mpReset)).toBe(true);
        if (isActionDenied(mpReset)) {
          expect(mpReset.code).toBe('FORBIDDEN');
          expect(mpReset.message).toBe(
            "[FORBIDDEN] Permission 'admin:data_reset' is required to resetDemoDataAction.",
          );
        }

        // Admin (P-000004) without MFA is denied with MFA_REQUIRED
        setTestEntraSessionOverride({
          personId: 'P-000004',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000004',
          email: 'huw.pritchard@notalawfirm.example',
          displayName: 'Huw Pritchard',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: false,
          amr: ['pwd'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const noMfaClear = await clearAllDataAction();
        expect(isActionDenied(noMfaClear)).toBe(true);
        if (isActionDenied(noMfaClear)) {
          expect(noMfaClear.code).toBe('MFA_REQUIRED');
          expect(noMfaClear.message).toBe(
            "[MFA_REQUIRED] Multi-factor authentication (MFA) is required for administrative permission 'admin:data_reset' (clearAllDataAction).",
          );
        }

        // Admin with MFA in live environment is denied with FORBIDDEN
        setTestEntraSessionOverride({
          personId: 'P-000004',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000004',
          email: 'huw.pritchard@notalawfirm.example',
          displayName: 'Huw Pritchard',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const prevEnv = process.env.PLATFORM_ENVIRONMENT;
        try {
          process.env.PLATFORM_ENVIRONMENT = 'live';
          setActiveTenantConfigForTesting({
            ...getActiveTenantRawBaseConfig(),
            environment: 'live',
            featureFlags: {
              ...(getActiveTenantRawBaseConfig().featureFlags as Record<string, unknown>),
              enableDemoMode: false,
            },
          });
          await getPartyRepository().putPeople(testDataResetContext(), loadCommittedSeedStore().people);
          const liveReset = await resetDemoDataAction();
          expect(isActionDenied(liveReset)).toBe(true);
          if (isActionDenied(liveReset)) {
            expect(liveReset.code).toBe('FORBIDDEN');
            expect(liveReset.message).toBe(
              'Demo data reset is disabled in the live environment.',
            );
          }
          const liveClear = await clearAllDataAction();
          expect(isActionDenied(liveClear)).toBe(true);
          if (isActionDenied(liveClear)) {
            expect(liveClear.code).toBe('FORBIDDEN');
            expect(liveClear.message).toBe(
              'Clearing all data is disabled in the live environment.',
            );
          }
        } finally {
          process.env.PLATFORM_ENVIRONMENT = prevEnv;
          setActiveTenantConfigForTesting(null);
        }

        // Non-live environment with enableDemoMode=false is also denied with its own reason
        const flagOffReset = await resetDemoDataAction();
        expect(isActionDenied(flagOffReset)).toBe(true);
        if (isActionDenied(flagOffReset)) {
          expect(flagOffReset.code).toBe('FORBIDDEN');
          expect(flagOffReset.message).toBe(
            'Demo data reset is disabled when enableDemoMode is false.',
          );
        }
        const flagOffClear = await clearAllDataAction();
        expect(isActionDenied(flagOffClear)).toBe(true);
        if (isActionDenied(flagOffClear)) {
          expect(flagOffClear.code).toBe('FORBIDDEN');
          expect(flagOffClear.message).toBe(
            'Clearing all data is disabled when enableDemoMode is false.',
          );
        }

        // Admin with MFA in test environment with enableDemoMode=true succeeds and writes data-reset / data-cleared audit entries with actor name & ID
        setActiveTenantConfigForTesting(null, {
          featureFlags: { enableDemoMode: true },
        });
        const okReset = await resetDemoDataAction();
        expect(isActionDenied(okReset)).toBe(false);
        const resetAudit = (await auditSinceTestStart()).find(
          (a) => a.action === 'data-reset',
        );
        expect(resetAudit).toBeDefined();
        expect(resetAudit?.byId).toBe('P-000004');
        expect(resetAudit?.newValue).toContain('Huw Pritchard');

        const okClear = await clearAllDataAction();
        expect(isActionDenied(okClear)).toBe(false);
        expect(await getPartyRepository().listAllPeople(testDataResetContext())).toHaveLength(0);
        const clearAudit = (await auditSinceTestStart()).find(
          (a) => a.action === 'data-cleared',
        );
        expect(clearAudit).toBeDefined();
        expect(clearAudit?.byId).toBe('P-000004');
        expect(clearAudit?.newValue).toContain('Huw Pritchard');
      } finally {
        await resetAllDemoData('P-000001', testDataResetContext());
        setTestEntraSessionOverride(undefined);
        setActiveTenantConfigForTesting(null);
      }
    });

    it('1b. approveSignOff and discussSignOff enforce signoff:approve, matter access, assignedPartnerId, no self-approval, status checks, and audit discussSignOff', async () => {
      const store = loadCommittedSeedStore();
      const ctx = testDataResetContext();
      // SO-000001: requestedById P-000002, assignedPartnerId P-000001, matterId M-000002, status Pending
      // 1. Fee earner (P-000002) lacks signoff:approve
      const feApprove = await runAsTestActor('P-000002', () =>
        approveSignOff('SO-000001', 'P-000002'),
      );
      expect(isActionDenied(feApprove)).toBe(true);

      // 2. Partner who is NOT assignedPartnerId (P-000005 is another partner) is denied when assignedPartnerId is set
      const otherPartnerApprove = await runAsTestActor('P-000005', () =>
        approveSignOff('SO-000001', 'P-000005'),
      );
      expect(isActionDenied(otherPartnerApprove)).toBe(true);
      if (isActionDenied(otherPartnerApprove)) {
        expect(otherPartnerApprove.message).toMatch(/assigned partner/i);
      }

      // 3. No self-approval even when actor holds signoff:approve and assignedPartnerId matches or is null
      let item1 = (await getTaskWorkflowRepository().getSignOffById(ctx, 'SO-000001', { includeRestricted: true }))!;
      item1.requestedById = 'P-000001';
      await getTaskWorkflowRepository().deleteSignOffById(ctx, 'SO-000001');
      await getTaskWorkflowRepository().putSignOff(ctx, item1);
      const selfApprove = await runAsTestActor('P-000001', () =>
        approveSignOff('SO-000001', 'P-000001'),
      );
      expect(isActionDenied(selfApprove)).toBe(true);
      if (isActionDenied(selfApprove)) {
        expect(selfApprove.message).toMatch(/self-approval/i);
      }
      const selfDiscuss = await runAsTestActor('P-000001', () =>
        discussSignOff('SO-000001', 'Self note', 'P-000001'),
      );
      expect(isActionDenied(selfDiscuss)).toBe(true);
      item1.requestedById = 'P-000002';
      await getTaskWorkflowRepository().deleteSignOffById(ctx, 'SO-000001');
      await getTaskWorkflowRepository().putSignOff(ctx, item1);

      // 4. Restricted linked matter that the assigned partner cannot access is denied
      const linkedMatter = (await getMatterRepository().getMatterById<Matter>(ctx, item1.matterId!))!;
      linkedMatter.hasEthicalWall = true;
      linkedMatter.restrictedAccessUserIds = ['P-000005'];
      linkedMatter.responsiblePartnerId = 'P-000005';
      linkedMatter.supervisingPartnerId = 'P-000005';
      linkedMatter.leadFeeEarnerId = 'P-000005';
      linkedMatter.teamMemberIds = ['P-000005'];
      await getMatterRepository().putMatter(ctx, linkedMatter, { expectedRowVersion: null });
      const wallDenied = await runAsTestActor('P-000001', () =>
        approveSignOff('SO-000001', 'P-000001'),
      );
      expect(isActionDenied(wallDenied)).toBe(true);
      if (isActionDenied(wallDenied)) {
        expect(wallDenied.message).toMatch(/matter/i);
      }
      linkedMatter.hasEthicalWall = false;
      linkedMatter.restrictedAccessUserIds = [];
      linkedMatter.responsiblePartnerId = 'P-000001';
      linkedMatter.supervisingPartnerId = 'P-000001';
      await getMatterRepository().putMatter(ctx, linkedMatter, { expectedRowVersion: null });

      // 5. discussSignOff writes an audit entry and transitions status to Discussing
      const discRes = await runAsTestActor('P-000001', () =>
        discussSignOff('SO-000001', 'Need client confirmation first', 'P-000001'),
      );
      expect(isActionDenied(discRes)).toBe(false);
      item1 = (await getTaskWorkflowRepository().getSignOffById(ctx, 'SO-000001', { includeRestricted: true }))!;
      expect(item1.status).toBe('Discussing');
      const discAudit = (await auditSinceTestStart()).find(
        (a) =>
          a.field === 'Partner sign-off' &&
          a.newValue?.includes('Discussing: Write-off'),
      );
      expect(discAudit).toBeDefined();

      // 6. When assignedPartnerId is null, any holder of signoff:approve (who is not requestedById and can access the matter) may approve
      item1.assignedPartnerId = null;
      await getTaskWorkflowRepository().deleteSignOffById(ctx, 'SO-000001');
      await getTaskWorkflowRepository().putSignOff(ctx, item1);
      const unassignedApprove = await runAsTestActor('P-000038', () =>
        approveSignOff('SO-000001', 'P-000038'),
      );
      expect(isActionDenied(unassignedApprove)).toBe(false);
      item1 = (await getTaskWorkflowRepository().getSignOffById(ctx, 'SO-000001', { includeRestricted: true }))!;
      expect(item1.status).toBe('Approved');

      // 7. Re-approving or discussing an already Approved sign-off is denied
      const reApprove = await runAsTestActor('P-000038', () =>
        approveSignOff('SO-000001', 'P-000038'),
      );
      expect(isActionDenied(reApprove)).toBe(true);
      const reDiscuss = await runAsTestActor('P-000038', () =>
        discussSignOff('SO-000001', 'Too late', 'P-000038'),
      );
      expect(isActionDenied(reDiscuss)).toBe(true);
    });

    it('1c (B3). anonymiseExpiredEnquiries requires enquiry:anonymise and enforces isReadyForRetentionAnonymisation for single enquiries as well as bulk', async () => {
      const ctx = testDataResetContext();
      // Fee earner (P-000002) is denied enquiry:anonymise
      await expect(
        runAsTestActor('P-000002', () => anonymiseExpiredEnquiries('P-000002')),
      ).rejects.toThrow(AuthorisationError);

      // Find a closed unconverted enquiry that is RECENT (not past retentionMonths)
      const allEnquiries = await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx);
      let closedEnq = allEnquiries.find(
        (e) => e.status === 'Declined' && !e.anonymisedAt,
      )!;
      closedEnq.receivedAt = new Date().toISOString();
      await getIntakeQuoteRepository().putEnquiry(ctx, closedEnq);
      const origFirstName = closedEnq.firstName;

      // Single-enquiry call with Risk & Compliance (P-000003) must NOT anonymise a recent closed enquiry (B3 regression)
      const prematureCount = await runAsTestActor('P-000003', () =>
        anonymiseExpiredEnquiries('P-000003', closedEnq.id),
      );
      expect(prematureCount).toBe(0);
      closedEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, closedEnq.id, { includeRestricted: true }))!;
      expect(closedEnq.firstName).toBe(origFirstName);
      expect(closedEnq.anonymisedAt).toBeNull();

      // Move receivedAt past retention period (24 months ago) -> now single-enquiry call anonymises it
      const twoYearsAgo = new Date();
      twoYearsAgo.setMonth(twoYearsAgo.getMonth() - 24);
      closedEnq.receivedAt = twoYearsAgo.toISOString();
      await getIntakeQuoteRepository().putEnquiry(ctx, closedEnq);
      const expiredCount = await runAsTestActor('P-000003', () =>
        anonymiseExpiredEnquiries('P-000003', closedEnq.id),
      );
      expect(expiredCount).toBe(1);
      closedEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, closedEnq.id, { includeRestricted: true }))!;
      expect(closedEnq.firstName).toBe('Anonymised');
      expect(closedEnq.anonymisedAt).toBeTruthy();
    });

    it('1d. remindTeamLeadOverdueCompliance requires risk:view', async () => {
      // Fee earner (P-000002) lacks risk:view
      const denied = await runAsTestActor('P-000002', () =>
        remindTeamLeadOverdueCompliance('TM-000001', 'P-000002'),
      );
      expect(isActionDenied(denied)).toBe(true);

      // Risk & compliance (P-000003) has risk:view
      const allowed = await runAsTestActor('P-000003', () =>
        remindTeamLeadOverdueCompliance('TM-000001', 'P-000003'),
      );
      expect(isActionDenied(allowed)).toBe(false);
      expect(allowed.ok).toBe(true);
    });

    it('1e (B11). savePersonRecord rejects security field mutations, enforces employee:edit_core on legacy/leaver paths, enforces contact:create/edit, and preserves entraObjectId', async () => {
      const ctx = testDataResetContext();
      const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
      const feeEarner = allPeople.find((p) => p.id === 'P-000002')!;

      // 1. A fee earner cannot add admin to their own roles by saving their person record
      const selfEscalateRes = await runAsTestActor(feeEarner.id, () =>
        savePersonRecord(
          {
            firstName: feeEarner.firstName,
            surname: feeEarner.surname,
            roles: ['fee_earner', 'admin'],
          },
          { id: feeEarner.id, byId: feeEarner.id },
        ),
      );
      expect(isActionDenied(selfEscalateRes)).toBe(true);
      expect(
        (await getPartyRepository().getPersonById<Person>(ctx, feeEarner.id))?.roles,
      ).not.toContain('admin');

      // Also rejected when spreading existing person and mutating roles or permissionOverrides
      const spreadEscalateRes = await runAsTestActor(feeEarner.id, () =>
        savePersonRecord(
          {
            ...feeEarner,
            permissionOverrides: { grant: ['admin:access'], revoke: [] },
          },
          { id: feeEarner.id, byId: feeEarner.id },
        ),
      );
      expect(isActionDenied(spreadEscalateRes)).toBe(true);

      // 2. worksAtFirm: false without employee:edit_core is denied
      const leaverWithoutPermRes = await runAsTestActor(feeEarner.id, () =>
        savePersonRecord(
          {
            firstName: feeEarner.firstName,
            surname: feeEarner.surname,
          },
          { id: feeEarner.id, byId: feeEarner.id, worksAtFirm: false },
        ),
      );
      expect(isActionDenied(leaverWithoutPermRes)).toBe(true);
      expect(leaverWithoutPermRes.errors?.permission).toMatch(/employee:edit_core/);

      // Legacy isEmployee: true without rawEmpInput and without employee:edit_core is also denied
      const legacyEmpCreateDenied = await runAsTestActor(feeEarner.id, () =>
        savePersonRecord(
          {
            firstName: 'Unauthorised',
            surname: 'Hire',
            isEmployee: true,
            employeeRoleId: 'employee_role.fee_earner',
          },
          { byId: feeEarner.id },
        ),
      );
      expect(isActionDenied(legacyEmpCreateDenied)).toBe(true);

      // 3. Contact create without contact:create (Finance P-000009 lacks contact:create and contact:edit) is denied
      const finCreateContact = await runAsTestActor('P-000009', () =>
        savePersonRecord(
          {
            firstName: 'Invented',
            surname: 'Prospect',
          },
          { byId: 'P-000009' },
        ),
      );
      expect(isActionDenied(finCreateContact)).toBe(true);
      expect(finCreateContact.errors?.permission).toMatch(/contact:create/);

      // Contact edit without contact:edit is denied
      const existingContact = allPeople.find((p) => !p.isEmployee && !p.employment)!;
      const finEditContact = await runAsTestActor('P-000009', () =>
        savePersonRecord(
          {
            firstName: existingContact.firstName,
            surname: 'ChangedByFinance',
          },
          { id: existingContact.id, byId: 'P-000009' },
        ),
      );
      expect(isActionDenied(finEditContact)).toBe(true);
      expect(finEditContact.errors?.permission).toMatch(/contact:edit/);

      // 4. entraObjectId survives a save
      feeEarner.entraObjectId = '00000000-0000-4000-8000-000000000002';
      await getPartyRepository().putPerson(ctx, feeEarner);
      const partnerUpdateRes = await runAsTestActor('P-000001', () =>
        savePersonRecord(
          {
            firstName: feeEarner.firstName,
            surname: feeEarner.surname,
            preferredName: 'Daf',
          },
          { id: feeEarner.id, byId: 'P-000001' },
        ),
      );
      expect(isActionDenied(partnerUpdateRes)).toBe(false);
      expect(partnerUpdateRes.errors).toBeUndefined();
      // R555: non-admin save return omits entraObjectId & permissionOverrides whilst preserving them in PostgreSQL
      expect(partnerUpdateRes.person.entraObjectId).toBeUndefined();
      expect(partnerUpdateRes.person.permissionOverrides).toBeUndefined();
      const reloadedFeeEarner = (await getPartyRepository().getPersonById<Person>(
        ctx,
        feeEarner.id,
      ))!;
      expect(reloadedFeeEarner.entraObjectId).toBe(
        '00000000-0000-4000-8000-000000000002',
      );

      // 5 (R252). savePersonAction strips caller-supplied internalSystemStep so a user without contact:create/edit cannot bypass the check
      const riskOfficer = allPeople.find((p) => p.id === 'P-000003')!;
      const savedOverrides = riskOfficer.permissionOverrides;
      riskOfficer.permissionOverrides = {
        grant: ['employee:edit_core'],
        revoke: ['contact:create', 'contact:edit'],
      };
      await getPartyRepository().putPerson(ctx, riskOfficer);
      setTestEntraSessionOverride({
        personId: riskOfficer.id,
        tenantId: 'not-a-law-firm',
        oid: '00000000-0000-4000-8000-000000000003',
        tid: '00000000-0000-4000-8000-000000000099',
        sub: riskOfficer.id,
        email: 'bethan.rees@notalawfirm.example',
        displayName: 'Bethan Rees',
        entraRoles: [],
        mappedRoles: ['risk_compliance'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      try {
        const spoofedCreate = await savePersonAction(
          { firstName: 'Spoofed', surname: 'InternalStep' },
          {
            internalSystemStep: 'enquiry_conversion',
          } as unknown as Parameters<typeof savePersonAction>[1],
        );
        expect(isActionDenied(spoofedCreate)).toBe(true);
        expect(spoofedCreate.errors?.permission).toMatch(/contact:create/);

        const spoofedEdit = await savePersonAction(
          {
            firstName: existingContact.firstName,
            surname: 'SpoofedEdit',
          },
          {
            id: existingContact.id,
            internalSystemStep: 'enquiry_conversion',
          } as unknown as Parameters<typeof savePersonAction>[1],
        );
        expect(isActionDenied(spoofedEdit)).toBe(true);
        expect(spoofedEdit.errors?.permission).toMatch(/contact:edit/);
      } finally {
        riskOfficer.permissionOverrides = savedOverrides;
        await getPartyRepository().putPerson(ctx, riskOfficer);
        setTestEntraSessionOverride(null);
      }
    });

    it('1f (B12). ethical-wall barriers fail closed in canAccessMatter and all wrappers under S1-D12 without matter:restricted:access bypass', () => {
      const store = loadCommittedSeedStore();
      const emptyWallMatter: Matter = {
        ...store.matters.find((m) => m.id === 'M-000001')!,
        id: 'M-EMPTY-WALL',
        isStaffMatter: false,
        hasEthicalWall: true,
        restrictedAccessUserIds: [],
        responsiblePartnerId: 'P-000005',
        supervisingPartnerId: 'P-000005',
        leadFeeEarnerId: 'P-000005',
        teamMemberIds: [],
      };
      const emptyWallBarrier: InformationBarrierRecord = {
        id: 'IB-EMPTY-WALL',
        tenantId: 'not-a-law-firm',
        name: 'Empty Wall Test Barrier',
        sourceKind: 'migrated_ethical_wall',
        status: 'active',
        reason: 'Migrated ethical wall',
        approvedByPersonId: 'P-000003',
        approvedAt: '2026-11-01T00:00:00Z',
        sourceMatterId: emptyWallMatter.id,
        sourceConflictMatchId: null,
        targets: [
          {
            tenantId: 'not-a-law-firm',
            barrierId: 'IB-EMPTY-WALL',
            targetType: 'matter',
            targetId: emptyWallMatter.id,
            addedByPersonId: 'P-000003',
            addedAt: '2026-11-01T00:00:00Z',
          },
        ],
        principals: [
          {
            tenantId: 'not-a-law-firm',
            barrierId: 'IB-EMPTY-WALL',
            personId: 'P-000005',
            effect: 'allow',
            addedByPersonId: 'P-000003',
            addedAt: '2026-11-01T00:00:00Z',
            note: null,
          },
        ],
        liftedByPersonId: null,
        liftedAt: null,
        liftReason: null,
        createdByPersonId: 'P-000003',
        createdAt: '2026-11-01T00:00:00Z',
        updatedByPersonId: 'P-000003',
        updatedAt: '2026-11-01T00:00:00Z',
        rowVersion: 1,
      };
      const emptyWallTargetKeys = collectBarrierTargetKeysForRecords({
        matters: [emptyWallMatter],
      });
      const wallBarrierCtxFor = (viewerId: string) =>
        createViewerBarrierContextInternal({
          tenantId: 'not-a-law-firm',
          viewerId,
          coveredTargetKeys: [
            ...emptyWallTargetKeys.matterIds.map((id) => toBarrierTargetKey('matter', id)),
            ...emptyWallTargetKeys.personIds.map((id) => toBarrierTargetKey('person', id)),
            ...emptyWallTargetKeys.organisationIds.map((id) =>
              toBarrierTargetKey('organisation', id),
            ),
          ],
          evaluations: [
            evaluateBarriersListForViewer('matter', emptyWallMatter.id, viewerId, [
              emptyWallBarrier,
            ]),
          ],
        });

      // Unnamed partner (P-000001) lacks allow -> denied
      const partner = store.people.find((p) => p.id === 'P-000001')!;
      expect(
        canPersonAccessMatter(
          emptyWallMatter,
          partner.id,
          partner,
          {
            allPeople: store.people,
            teams: store.teams,
          },
          wallBarrierCtxFor(partner.id),
        ),
      ).toBe(false);

      // Unnamed fee earner (P-000002) -> denied
      const feeEarner = store.people.find((p) => p.id === 'P-000002')!;
      expect(
        canPersonAccessMatter(
          emptyWallMatter,
          feeEarner.id,
          feeEarner,
          {
            allPeople: store.people,
            teams: store.teams,
          },
          wallBarrierCtxFor(feeEarner.id),
        ),
      ).toBe(false);

      // Admin without oversight -> denied
      const adminWithoutOversight: Person = {
        ...store.people.find((p) => p.id === 'P-000004')!,
        permissionOverrides: {
          grant: [],
          revoke: ['matter:restricted:access'],
        },
      };
      expect(
        canPersonAccessMatter(
          emptyWallMatter,
          adminWithoutOversight.id,
          adminWithoutOversight,
          {
            allPeople: store.people,
            teams: store.teams,
          },
          wallBarrierCtxFor(adminWithoutOversight.id),
        ),
      ).toBe(false);

      // Document generation wrapper also fails closed on active ethical-wall barrier
      expect(
        canActorAccessMatterRecord(
          {
            id: partner.id,
            tenantId: 'not-a-law-firm',
            roles: ['partner'],
          },
          {
            id: emptyWallMatter.id,
            isStaffMatter: false,
            hasEthicalWall: true,
            restrictedAccessUserIds: [],
            responsiblePartnerId: 'P-000005',
          },
          getActiveTenantConfiguration(),
          wallBarrierCtxFor(partner.id),
        ),
      ).toBe(false);

      // Named/allowed participant (P-000005) is allowed, while Risk & Compliance (P-000003) has NO S1-D12 bypass (R885)
      const namedPartner = store.people.find((p) => p.id === 'P-000005')!;
      const riskOfficer = store.people.find((p) => p.id === 'P-000003')!;
      expect(
        canPersonAccessMatter(
          emptyWallMatter,
          namedPartner.id,
          namedPartner,
          {
            allPeople: store.people,
            teams: store.teams,
          },
          wallBarrierCtxFor(namedPartner.id),
        ),
      ).toBe(true);
      expect(
        canPersonAccessMatter(
          emptyWallMatter,
          riskOfficer.id,
          riskOfficer,
          {
            allPeople: store.people,
            teams: store.teams,
          },
          wallBarrierCtxFor(riskOfficer.id),
        ),
      ).toBe(false);
    });
  });

  describe('S0-04: Admin saves and PMS link actions require admin:access or finance:manage_links with MFA, plus PMS creation and team self-escalation guards', () => {
    it('denies all 22 S0-04 actions without permission or without MFA, and allows them with MFA', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const orgStructure = store.orgStructure!;
        const taskSettings = store.taskSettings;
        const matterCostsConfig = store.matterCostsConfig!;
        const firstValue = store.values.find((v) => v.listKey === 'enquiry_channel') ?? store.values[0]!;
        const firstValueId = firstValue.id;
        const firstWorkTypeSubId = (
          store.values.find((v) => Boolean(v.parentId)) ?? store.values[0]!
        ).id;

        const invokeAll22 = async () => {
          const results = [
            await addChoiceValueAction({
              listKey: firstValue.listKey,
              label: 'S0-04 Test Source',
            }),
            await updateChoiceValueAction(firstValueId, {
              description: 'S0-04 description',
            }),
            await reorderChoiceValueAction(firstValueId, 1),
            await createMatterStageGroupAction({
              label: 'S0-04 Stage Group',
              mode: 'scratch',
            }),
            await saveCustomFieldAction({
              recordType: 'person',
              label: 'S0-04 Custom Field',
              fieldType: 'text',
              section: 'A',
              required: false,
            }),
            await reorderCustomFieldAction(store.customFields[0]!.id, 1),
            await saveTeamAction({
              name: 'S0-04 Test Team',
              memberIds: ['P-000001', 'P-000002'],
              leadIds: ['P-000001'],
              practiceAreaIds: [],
            }),
            await saveEnquirySettingsAction({ retentionMonths: 18 }),
            await saveTaskSettingsAction(taskSettings),
            await saveOrgStructureAction(orgStructure),
            await saveMatterPartyRelationshipAction({
              code: 'S004_REL',
              label: 'S0-04 Relationship',
              isNew: true,
            }),
            await reorderMatterPartyRelationshipAction('S004_REL', -1),
            await deleteMatterPartyRelationshipAction('S004_REL'),
            await saveMatterPartyCapacityAction({
              code: 'S004_CAP',
              label: 'S0-04 Capacity',
              group: 'Ownership, control and authority',
              allowedRelationships: ['CLIENT'],
              profiles: ['ALL'],
              isNew: true,
            }),
            await deleteMatterPartyCapacityAction('S004_CAP'),
            await updateWorkTypeProfilesAction(firstWorkTypeSubId, ['CORP']),
            await saveMatterCostsConfigAction(matterCostsConfig),
            await syncMatterCostsRatesFromPmsAction(),
            await linkPmsRecordAction('organisation', 'O-000001', 'CL-S004'),
            await unlinkPmsRecordAction(
              (
                await getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(
                  testDataResetContext(),
                )
              ).find((l) => l.pmsCode === 'CL-S004')?.id ??
                (
                  await getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(
                    testDataResetContext(),
                  )
                )[0]!.id,
            ),
            await rerunAutomaticPmsMatchingAction(),
            await createRecordFromPmsAction('organisation', 'CL001'),
          ];
          return results;
        };

        // 1. Fee earner (P-000002) with MFA is denied (FORBIDDEN) on all 22 actions
        setTestEntraSessionOverride({
          personId: 'P-000002',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000002',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000002',
          email: 'dafydd.evans@notalawfirm.example',
          displayName: 'Dafydd Evans',
          entraRoles: ['fee_earner'],
          mappedRoles: ['fee_earner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const deniedNoPerm = await invokeAll22();
        for (const res of deniedNoPerm) {
          expect(isActionDenied(res)).toBe(true);
          if (isActionDenied(res)) {
            expect(res.code).toBe('FORBIDDEN');
          }
        }

        // 2. Admin (P-000004) without MFA is denied (MFA_REQUIRED) on all 22 actions
        setTestEntraSessionOverride({
          personId: 'P-000004',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000004',
          email: 'huw.pritchard@notalawfirm.example',
          displayName: 'Huw Pritchard',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: false,
          amr: ['pwd'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const deniedNoMfa = await invokeAll22();
        for (const res of deniedNoMfa) {
          expect(isActionDenied(res)).toBe(true);
          if (isActionDenied(res)) {
            expect(res.code).toBe('MFA_REQUIRED');
          }
        }

        // 3. Admin (P-000004) with MFA is allowed on all 22 actions
        setTestEntraSessionOverride({
          personId: 'P-000004',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000004',
          email: 'huw.pritchard@notalawfirm.example',
          displayName: 'Huw Pritchard',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const allowedWithMfa = await invokeAll22();
        for (const res of allowedWithMfa) {
          expect(isActionDenied(res)).toBe(false);
        }
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('enforces employee:edit_core and matter:create on createRecordFromPmsAction and prevents self-escalation into team leadIds', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();
        const adminPerson = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000004'))!;

        setTestEntraSessionOverride({
          personId: adminPerson.id,
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000004',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: adminPerson.id,
          email: 'huw.pritchard@notalawfirm.example',
          displayName: 'Huw Pritchard',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });

        // Self-escalation check: admin (P-000004) cannot add themselves into leadIds
        const selfLeadAttempt = await saveTeamAction({
          name: 'Self Lead Escalation Team',
          memberIds: [adminPerson.id, 'P-000001'],
          leadIds: [adminPerson.id],
          practiceAreaIds: [],
        });
        expect(isActionDenied(selfLeadAttempt)).toBe(true);
        expect(selfLeadAttempt.error).toMatch(/SELF_MODIFICATION_FORBIDDEN/i);

        const existingTeam = store.teams.find(
          (t) => !t.leadIds.includes(adminPerson.id),
        )!;
        const selfLeadEditAttempt = await saveTeamAction({
          id: existingTeam.id,
          name: existingTeam.name,
          description: existingTeam.description,
          memberIds: [...existingTeam.memberIds, adminPerson.id],
          leadIds: [...existingTeam.leadIds, adminPerson.id],
          practiceAreaIds: existingTeam.practiceAreaIds,
        });
        expect(isActionDenied(selfLeadEditAttempt)).toBe(true);
        expect(selfLeadEditAttempt.error).toMatch(/SELF_MODIFICATION_FORBIDDEN/i);

        // Revoke employee:edit_core on adminPerson -> createRecordFromPmsAction('employee', ...) is denied and creates no employee
        adminPerson.permissionOverrides = {
          grant: [],
          revoke: ['employee:edit_core'],
        };
        await getPartyRepository().putPerson(ctx, adminPerson);
        const currentPmsLinks1 = await getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(ctx);
        await getPmsRepository().putPmsLinks(
          ctx,
          currentPmsLinks1.filter((l) => l.entityType !== 'employee'),
          { replaceAll: true },
        );
        const peopleCountBefore = (await getPartyRepository().listAllPeople(ctx)).length;
        const empFromPmsDenied = await createRecordFromPmsAction('employee', 'FE01');
        expect(isActionDenied(empFromPmsDenied)).toBe(true);
        expect(empFromPmsDenied.ok).toBe(false);
        expect(empFromPmsDenied.error).toMatch(/employee:edit_core/i);
        expect((await getPartyRepository().listAllPeople(ctx)).length).toBe(peopleCountBefore);

        // Revoke matter:create on adminPerson -> createRecordFromPmsAction('matter', ...) is denied
        adminPerson.permissionOverrides = {
          grant: [],
          revoke: ['matter:create'],
        };
        await getPartyRepository().putPerson(ctx, adminPerson);
        const currentPmsLinks2 = await getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(ctx);
        await getPmsRepository().putPmsLinks(
          ctx,
          currentPmsLinks2.filter((l) => l.entityType !== 'matter'),
          { replaceAll: true },
        );
        const mattersCountBefore = (await getMatterRepository().listAllMattersUnfiltered(ctx)).length;
        const matterFromPmsDenied = await createRecordFromPmsAction(
          'matter',
          'MAT-PMS-001',
        );
        expect(isActionDenied(matterFromPmsDenied)).toBe(true);
        expect(matterFromPmsDenied.ok).toBe(false);
        expect(matterFromPmsDenied.error).toMatch(/matter:create/i);
        expect((await getMatterRepository().listAllMattersUnfiltered(ctx)).length).toBe(mattersCountBefore);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });
  });

  describe('20. S0-05 Record Actions: Tasks, Enquiries, Quotes, Notes, and Leaver Reassignment (B8, B9, Item 13)', () => {
    it('denies task comment, task save, and task reassign on restricted matters or when not a team lead (B9)', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();
        // Create an ethical wall matter visible only to P-000001
        const wallMatter = (await getMatterRepository().getMatterById<Matter>(ctx, 'M-000001'))!;
        wallMatter.hasEthicalWall = true;
        wallMatter.restrictedAccessUserIds = ['P-000001'];
        wallMatter.responsiblePartnerId = 'P-000001';
        wallMatter.supervisingPartnerId = 'P-000001';
        wallMatter.leadFeeEarnerId = 'P-000001';
        wallMatter.teamMemberIds = [];
        await getMatterRepository().putMatter(ctx, wallMatter, { expectedRowVersion: null });

        // Create a task linked to that restricted matter
        const createRes = await runAsTestActor('P-000001', () =>
          saveTaskRecord(
            {
              title: 'Confidential wall task',
              dueAt: '2026-12-01',
              assignedPersonId: 'P-000001',
              linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
            },
            'P-000001',
          ),
        );
        expect(createRes.task).toBeDefined();
        const wallTask = createRes.task!;

        // Fee earner P-000002 (not on allowlist) cannot see the task in task loaders
        const [tasksFeeEarner, taskDetailFeeEarner] = await runAsTestActor('P-000002', () =>
          Promise.all([
            loadTasksListPageData('P-000002', { statusFilter: 'all', pageSize: 200 }),
            loadTaskDetailPageData('P-000002', wallTask.id),
          ]),
        );
        expect(tasksFeeEarner.tasks.some((t) => t.id === wallTask.id)).toBe(false);
        expect(taskDetailFeeEarner).toBeNull();

        // B9: P-000002 cannot comment on a task linked to a restricted matter
        const initialCommentCount = wallTask.comments?.length ?? 0;
        const commentDenied = await runAsTestActor('P-000002', () =>
          addTaskCommentRecord(
            wallTask.id,
            'Attempted comment on restricted matter task',
            'P-000002',
          ),
        );
        expect(isActionDenied(commentDenied)).toBe(true);
        if (isActionDenied(commentDenied)) {
          expect(commentDenied.code).toBe('FORBIDDEN');
          expect(commentDenied.message).toBe('Task not found or access denied.');
        }
        const wallTaskAfterCommentAttempt = await getTaskWorkflowRepository().getTaskById<Task>(
          ctx,
          wallTask.id,
        );
        expect(wallTaskAfterCommentAttempt?.comments?.length ?? 0).toBe(
          initialCommentCount,
        );

        // P-000002 cannot link a new task to the restricted matter
        const linkRestrictedDenied = await runAsTestActor('P-000002', () =>
          saveTaskRecord(
            {
              title: 'Probe restricted matter',
              dueAt: '2026-12-01',
              assignedPersonId: 'P-000002',
              linkedRecords: [{ recordType: 'matter', recordId: wallMatter.id }],
            },
            'P-000002',
          ),
        );
        expect(isActionDenied(linkRestrictedDenied)).toBe(true);

        // Non-lead fee earner (P-000002) cannot reassign a task created by and assigned to P-000001
        const teamWithoutP2Lead = store.teams.find((t) => !t.leadIds.includes('P-000002'))!;
        const normalTaskRes = await runAsTestActor('P-000001', () =>
          saveTaskRecord(
            {
              title: 'Normal team task',
              dueAt: '2026-12-01',
              assignedPersonId: 'P-000001',
              assignedTeamId: teamWithoutP2Lead.id,
            },
            'P-000001',
          ),
        );
        const normalTask = normalTaskRes.task!;
        const reassignDenied = await runAsTestActor('P-000002', () =>
          saveTaskRecord(
            {
              id: normalTask.id,
              title: normalTask.title,
              dueAt: normalTask.dueAt,
              assignedPersonId: 'P-000002',
              assignedTeamId: normalTask.assignedTeamId,
            },
            'P-000002',
          ),
        );
        expect(isActionDenied(reassignDenied)).toBe(true);
      } finally {
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('enforces reopenEnquiryRecord rules and preserves unassigned status as New when unassigned (B8)', async () => {
      try {
        const ctx = testDataResetContext();
        await resetAllDemoData('P-000001', ctx);
        const store = loadCommittedSeedStore();
        const allEnquiries = await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx);
        const openEnq = allEnquiries.find((e) => e.status === 'New' || e.status === 'Assigned')!;

        // 1. Reopening an already-open enquiry is denied
        const reopenOpenDenied = await runAsTestActor('P-000001', () =>
          reopenEnquiryRecord(openEnq.id, 'P-000001'),
        );
        expect(isActionDenied(reopenOpenDenied)).toBe(true);

        // 2. Reopening a Converted enquiry is denied
        const convertedEnq = allEnquiries.find((e) => e.status === 'Converted') ?? openEnq;
        convertedEnq.status = 'Converted';
        await getIntakeQuoteRepository().putEnquiry(ctx, convertedEnq);
        const reopenConvertedDenied = await runAsTestActor('P-000001', () =>
          reopenEnquiryRecord(convertedEnq.id, 'P-000001'),
        );
        expect(isActionDenied(reopenConvertedDenied)).toBe(true);

        // 3. Prepare a closed (Declined) enquiry with assignedToId = null on team 0
        const team = store.teams.find((t) => t.leadIds.length > 0)!;
        const teamLeadId = team.leadIds[0]!;
        const closedEnq = allEnquiries[0]!;
        closedEnq.status = 'Declined';
        closedEnq.assignedToId = null;
        closedEnq.assignedTeamId = team.id;
        closedEnq.convertedMatterId = null;
        await getIntakeQuoteRepository().putEnquiry(ctx, closedEnq);

        // Non-lead, non-assignee fee earner (who is not in Intake) cannot reopen
        const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
        const nonLeadFeeEarner = allPeople.find(
          (p) =>
            p.isEmployee &&
            p.id !== teamLeadId &&
            p.roles?.includes('fee_earner') &&
            !store.teams.some((t) => t.leadIds.includes(p.id)) &&
            !store.teams.some(
              (t) => t.name.toLowerCase().includes('intake') && t.memberIds.includes(p.id),
            ),
        )!;
        // Grant enquiry:reopen override to test the service-level canUserReopenEnquiry check specifically
        nonLeadFeeEarner.permissionOverrides = {
          grant: ['enquiry:reopen'],
          revoke: [],
        };
        await getPartyRepository().putPerson(ctx, nonLeadFeeEarner);
        const reopenByNonLead = await runAsTestActor(nonLeadFeeEarner.id, () =>
          reopenEnquiryRecord(closedEnq.id, nonLeadFeeEarner.id),
        );
        expect(isActionDenied(reopenByNonLead)).toBe(true);
        if (isActionDenied(reopenByNonLead)) {
          expect(reopenByNonLead.code).toBe('FORBIDDEN');
          expect(reopenByNonLead.message).toBe(
            'Only the assignee, the team lead for the enquiry team, or an administrator may reopen this enquiry.',
          );
        }

        // R529: Intake / coordinator user (not assignee, not team lead, not admin) is also denied with the aligned message
        const intakeProbe = allPeople.find((p) => p.id === 'P-000042')!;
        intakeProbe.roles = ['intake'];
        intakeProbe.permissionOverrides = {
          grant: ['enquiry:reopen'],
          revoke: [],
        };
        await getPartyRepository().putPerson(ctx, intakeProbe);
        const reopenByIntake = await runAsTestActor(
          intakeProbe.id,
          () => reopenEnquiryRecord(closedEnq.id, intakeProbe.id),
          { roles: ['intake'] },
        );
        expect(isActionDenied(reopenByIntake)).toBe(true);
        if (isActionDenied(reopenByIntake)) {
          expect(reopenByIntake.code).toBe('FORBIDDEN');
          expect(reopenByIntake.message).toBe(
            'Only the assignee, the team lead for the enquiry team, or an administrator may reopen this enquiry.',
          );
        }

        // Team lead with enquiry:reopen revoked is refused (R267)
        const teamLeadPerson = allPeople.find((p) => p.id === teamLeadId)!;
        teamLeadPerson.permissionOverrides = {
          grant: [],
          revoke: ['enquiry:reopen'],
        };
        await getPartyRepository().putPerson(ctx, teamLeadPerson);
        const reopenNoPerm = await runAsTestActor(teamLeadId, () =>
          reopenEnquiryRecord(closedEnq.id, teamLeadId),
        );
        expect(isActionDenied(reopenNoPerm)).toBe(true);
        if (isActionDenied(reopenNoPerm)) {
          expect(reopenNoPerm.code).toBe('FORBIDDEN');
          expect(reopenNoPerm.message.trim().length).toBeGreaterThan(0);
        }
        teamLeadPerson.permissionOverrides = undefined;
        await getPartyRepository().putPerson(ctx, teamLeadPerson);

        // Team lead reopens unassigned closed enquiry -> status becomes 'New' and assignedToId stays null (B8)
        const reopenedRes = await runAsTestActor(teamLeadId, () =>
          reopenEnquiryRecord(closedEnq.id, teamLeadId),
        );
        expect(isActionDenied(reopenedRes)).toBe(false);
        expect(reopenedRes.enquiry?.status).toBe('New');
        expect(reopenedRes.enquiry?.assignedToId).toBeNull();
      } finally {
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('denies quote viewing and editing for the finance role, and hides quotes linked to hidden enquiries or restricted matters (quote:view, quote:edit, R267)', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const financeUser = store.people.find(
          (p) => p.isEmployee && p.roles?.includes('finance') && !p.roles?.includes('partner'),
        )!;
        expect(financeUser).toBeDefined();

        // Finance user does not hold quote:view -> loadEnquiriesListPageData returns empty quotes and loadShellContext lacks quote perms
        const [financeShell, financeEnquiries] = await runAsTestActor(
          financeUser.id,
          () =>
            Promise.all([
              loadShellContext(financeUser.id),
              loadEnquiriesListPageData(financeUser.id, { pageSize: 200 }),
            ]),
        );
        expect(financeShell.currentUserPermissions).not.toContain('quote:view');
        expect(financeShell.currentUserPermissions).not.toContain('quote:edit');
        expect(financeEnquiries.quotes).toEqual([]);

        // R267: Fee earner P-000002 holds quote:view, but quotes linked to a restricted matter or hidden enquiry are hidden
        const ctx = testDataResetContext();
        const wallMatter = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx))[0]!;
        wallMatter.hasEthicalWall = true;
        wallMatter.restrictedAccessUserIds = ['P-000001'];
        wallMatter.responsiblePartnerId = 'P-000001';
        wallMatter.supervisingPartnerId = 'P-000001';
        wallMatter.leadFeeEarnerId = 'P-000001';
        wallMatter.teamMemberIds = [];
        await getMatterRepository().putMatter(ctx, wallMatter, { expectedRowVersion: null });

        const allEnquiries = await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx);
        const allQuotes = await getIntakeQuoteRepository().listAllQuotesUnfiltered(ctx);
        const hiddenEnq = allEnquiries[0]!;
        hiddenEnq.status = 'Draft';
        hiddenEnq.createdById = 'P-000001';
        hiddenEnq.takenById = 'P-000001';
        await getIntakeQuoteRepository().putEnquiry(ctx, hiddenEnq);

        const quoteOnRestrictedMatter = allQuotes[0]!;
        quoteOnRestrictedMatter.convertedMatterId = wallMatter.id;
        quoteOnRestrictedMatter.linkedEnquiryId = null;
        await getIntakeQuoteRepository().putQuote(ctx, quoteOnRestrictedMatter);

        const quoteOnHiddenEnquiry = allQuotes[1]!;
        quoteOnHiddenEnquiry.linkedEnquiryId = hiddenEnq.id;
        quoteOnHiddenEnquiry.convertedMatterId = null;
        await getIntakeQuoteRepository().putQuote(ctx, quoteOnHiddenEnquiry);

        const [
          feeEarnerEnquiries,
          restrictedMatterQuoteDetail,
          hiddenEnquiryQuoteDetail,
        ] = await runAsTestActor('P-000002', () =>
          Promise.all([
            loadEnquiriesListPageData('P-000002', { pageSize: 200 }),
            loadQuoteDetailPageData('P-000002', quoteOnRestrictedMatter.id),
            loadQuoteDetailPageData('P-000002', quoteOnHiddenEnquiry.id),
          ]),
        );
        expect(feeEarnerEnquiries.shell.currentUserPermissions).toContain('quote:view');
        expect(
          feeEarnerEnquiries.quotes.some((q) => q.id === quoteOnRestrictedMatter.id),
        ).toBe(false);
        expect(
          feeEarnerEnquiries.quotes.some((q) => q.id === quoteOnHiddenEnquiry.id),
        ).toBe(false);
        expect(restrictedMatterQuoteDetail).toBeNull();
        expect(hiddenEnquiryQuoteDetail).toBeNull();

        const existingQuote = allQuotes[0]!;
        await runAsTestActor(financeUser.id, async () => {
          expect(
            isActionDenied(
              await saveQuoteRecord(
                {
                  clientType: 'prospect',
                  prospectName: 'Test Prospect',
                  practiceAreaId: existingQuote.practiceAreaId,
                  scope: 'Test scope',
                  feeBasis: 'Fixed fee',
                  feeAmountExVat: 1500,
                },
                { byId: financeUser.id },
              ),
            ),
          ).toBe(true);
          expect(
            isActionDenied(
              await markQuoteSentOfflineRecord({ quoteId: existingQuote.id }, financeUser.id),
            ),
          ).toBe(true);
          expect(
            isActionDenied(
              await logQuoteFollowUpRecord(
                existingQuote.id,
                { method: 'Phone', note: 'Follow up', nextFollowUpDate: '2026-12-01' },
                financeUser.id,
              ),
            ),
          ).toBe(true);
          expect(
            isActionDenied(
              await reviseQuoteRecord(
                existingQuote.id,
                {
                  feeBasis: 'Fixed fee',
                  feeAmountExVat: 2000,
                  scope: 'Revised scope',
                },
                financeUser.id,
              ),
            ),
          ).toBe(true);
          expect(
            isActionDenied(
              await recordQuoteOutcomeRecord(
                existingQuote.id,
                { outcome: 'Accepted' },
                financeUser.id,
              ),
            ),
          ).toBe(true);
        });
      } finally {
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('enforces dual permissions, leaver check, restricted matter allowlist update, SharePoint lifecycle sync, assignedPersonIds, open-only enquiries, and per-record audit on reassignLeaverOwnedRecords (Item 13, R266, R270)', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();
        const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
        const allOrgs = await getPartyRepository().listAllOrganisations<import('@/domain/types').Organisation>(ctx);
        const allMatters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
        const actor = allPeople.find((p) => p.id === 'P-000001')!;
        const activeEmp = allPeople.find((p) => p.id === 'P-000002')!;
        const replacementEmp = allPeople.find((p) => p.id === 'P-000003')!;

        const actorSession = {
          personId: actor.id,
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: actor.id,
          email: 'rhian.morgan@notalawfirm.example',
          displayName: 'Rhian Morgan',
          entraRoles: ['partner'],
          mappedRoles: ['partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        };
        const verifiedActorSession = verifySignedEntraSessionCookie(
          createSignedEntraSessionCookie(actorSession),
        )!;
        setTestEntraSessionOverride(verifiedActorSession);

        // 1. Rejects when source person is still an active employee (not a leaver)
        const notLeaverRes = await reassignLeaverOwnedRecords(
          activeEmp.id,
          replacementEmp.id,
          actor.id,
        );
        expect(isActionDenied(notLeaverRes)).toBe(true);

        // Mark P-000002 as a Leaver
        activeEmp.employment = {
          ...(activeEmp.employment ??
            createDefaultEmploymentRecord({
              person: activeEmp,
              allPeople,
              byId: 'P-000001',
              status: 'Leaver',
            })),
          status: 'Leaver',
        };
        await getPartyRepository().putPerson(ctx, activeEmp);

        // 2. Rejects when actor lacks matter:reassign_ownership or employee:edit_core
        actor.permissionOverrides = {
          grant: [],
          revoke: ['matter:reassign_ownership'],
        };
        await getPartyRepository().putPerson(ctx, actor);
        expect(
          isActionDenied(
            await reassignLeaverOwnedRecords(activeEmp.id, replacementEmp.id, actor.id),
          ),
        ).toBe(true);

        actor.permissionOverrides = {
          grant: [],
          revoke: ['employee:edit_core'],
        };
        await getPartyRepository().putPerson(ctx, actor);
        expect(
          isActionDenied(
            await reassignLeaverOwnedRecords(activeEmp.id, replacementEmp.id, actor.id),
          ),
        ).toBe(true);

        actor.permissionOverrides = undefined;
        await getPartyRepository().putPerson(ctx, actor);

        // 3. Set up restricted matter, multi-assignee open task, and closed enquiry owned by leaver
        const restrictedMatter = allMatters[0]!;
        restrictedMatter.hasEthicalWall = true;
        restrictedMatter.leadFeeEarnerId = activeEmp.id;
        restrictedMatter.restrictedAccessUserIds = ['P-000001', activeEmp.id];
        await getMatterRepository().putMatter(ctx, restrictedMatter, { expectedRowVersion: null });

        // Provision a document store folder on restrictedMatter so syncMatterLifecycleOnSaveSync is exercised (R266)
        await retryMatterDocumentProvisioning(restrictedMatter.id, actor.id, {
          session: verifiedActorSession,
        });

        const allTasks = await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx);
        const allEnquiries = await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx);
        let sharedTask = allTasks[0]!;
        sharedTask.status = 'To do';
        sharedTask.assignedPersonId = 'P-000001';
        sharedTask.assignedPersonIds = ['P-000001', activeEmp.id];
        await getTaskWorkflowRepository().putTask(ctx, sharedTask);

        // R270 & R293: findRecordsOwnedByLeavers finds multi-assignee tasks where leaver is in assignedPersonIds and labels roleField with assignedPersonIds
        const ownedBefore = findRecordsOwnedByLeavers(
          allPeople,
          allOrgs,
          allMatters,
          [sharedTask, ...allTasks.slice(1)],
          allEnquiries,
          activeEmp.id,
        );
        const coOwnedTaskItem = ownedBefore.find(
          (item) => item.recordType === 'task' && item.recordId === sharedTask.id,
        );
        expect(coOwnedTaskItem).toBeDefined();
        expect(coOwnedTaskItem?.roleField).toBe('assignedPersonIds');
        expect(coOwnedTaskItem?.roleLabel).toBe('Co-assignee');

        let closedEnq = allEnquiries[0]!;
        closedEnq.status = 'Declined';
        closedEnq.assignedToId = activeEmp.id;
        await getIntakeQuoteRepository().putEnquiry(ctx, closedEnq);

        let openEnq = allEnquiries[1]!;
        openEnq.status = 'Assigned';
        openEnq.assignedToId = activeEmp.id;
        await getIntakeQuoteRepository().putEnquiry(ctx, openEnq);

        const leaverAuditMark = Date.now();
        const okRes = await runWithActiveActorSession(
          {
            personId: actor.id,
            tenantId: 'not-a-law-firm',
            tokenRoles: ['partner'],
            expiresAtMs: Date.now() + 3_600_000,
            verifiedSession: verifiedActorSession,
          },
          async () => reassignLeaverOwnedRecords(activeEmp.id, replacementEmp.id, actor.id),
        );
        await flushDocumentLifecycleSyncForTesting();
        expect(isActionDenied(okRes)).toBe(false);
        expect(okRes.reassignedCount).toBeGreaterThan(0);

        // Restricted matter updated: replacement added, leaver removed, no extra users added
        const updatedRestrictedMatter = (await getMatterRepository().getMatterById<Matter>(
          ctx,
          restrictedMatter.id,
          { includeRestricted: true },
        ))!;
        expect(updatedRestrictedMatter.leadFeeEarnerId).toBe(replacementEmp.id);
        expect(updatedRestrictedMatter.restrictedAccessUserIds).toContain(replacementEmp.id);
        expect(updatedRestrictedMatter.restrictedAccessUserIds).not.toContain(activeEmp.id);
        expect(updatedRestrictedMatter.restrictedAccessUserIds).toContain('P-000001');

        // R266: SharePoint lifecycle re-permission sync job ran for the restricted matter
        await flushDocumentLifecycleSyncForTesting();
        const leaverCheckCtx = resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: 'P-000001',
            tenantId: getActiveTenantConfiguration().tenantId,
            email: 'admin@notalawfirm.example',
            name: 'Admin',
            roles: ['admin'],
            mfaVerified: true,
          },
          hostingMode: getActiveTenantConfiguration().hostingMode,
          environment: getActiveTenantConfiguration().environment,
          correlationId: 'corr-leaver-job-check',
        });
        const leaverSyncJob = (await getRepositorySingleton().listLifecycleJobs(leaverCheckCtx)).find(
          (j) =>
            j.matterId === restrictedMatter.id &&
            j.jobType === 'recalculate_permissions' &&
            j.correlationId.startsWith('corr-leaver-reassign-'),
        );
        expect(leaverSyncJob).toBeDefined();
        expect(leaverSyncJob?.status).toBe('succeeded');

        // Task assignedPersonIds updated
        sharedTask = (await getTaskWorkflowRepository().getTaskById(ctx, sharedTask.id, { includeRestricted: true }))!;
        expect(sharedTask.assignedPersonIds).toContain(replacementEmp.id);
        expect(sharedTask.assignedPersonIds).not.toContain(activeEmp.id);

        // Closed enquiry untouched; open enquiry reassigned
        closedEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, closedEnq.id, { includeRestricted: true }))!;
        openEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, openEnq.id, { includeRestricted: true }))!;
        expect(closedEnq.assignedToId).toBe(activeEmp.id);
        expect(openEnq.assignedToId).toBe(replacementEmp.id);

        // Per-record audit entries written for moved matter, task, and open enquiry
        const newAuditEntries = await auditEntriesWrittenSince(leaverAuditMark);
        expect(
          newAuditEntries.some(
            (a) => a.recordType === 'matter' && a.recordId === restrictedMatter.id,
          ),
        ).toBe(true);
        expect(
          newAuditEntries.some(
            (a) => a.recordType === 'task' && a.recordId === sharedTask.id,
          ),
        ).toBe(true);
        expect(
          newAuditEntries.some(
            (a) => a.recordType === 'enquiry' && a.recordId === openEnq.id,
          ),
        ).toBe(true);
      } finally {
        setTestEntraSessionOverride(null);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('enforces contact:create, contact:edit, internalSystemStep stripping on saveOrganisationAction (R252), record:merge on duplicates, enquiry permissions, R264 status/assignment lock, and R268 automatic enquiry assignment in saveTaskRecord (R267)', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();
        const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
        const allOrgs = await getPartyRepository().listAllOrganisations<import('@/domain/types').Organisation>(ctx);
        const financeUser = allPeople.find((p) => p.id === 'P-000009')!;
        const feeEarner = allPeople.find((p) => p.id === 'P-000002')!;
        const riskOfficer = allPeople.find((p) => p.id === 'P-000003')!;
        const existingOrg = allOrgs[0]!;
        const existingContact = allPeople.find((p) => !p.isEmployee)!;

        // 1. saveOrganisationRecord, createOrUpdateLink, and deleteLink enforce contact:create / contact:edit
        expect(
          isActionDenied(
            await runAsTestActor(financeUser.id, () =>
              saveOrganisationRecord(
                { legalName: 'Denied Org' },
                { byId: financeUser.id },
              ),
            ),
          ),
        ).toBe(true);
        expect(
          isActionDenied(
            await runAsTestActor(financeUser.id, () =>
              saveOrganisationRecord(
                { legalName: 'Denied Org Edit' },
                { id: existingOrg.id, byId: financeUser.id },
              ),
            ),
          ),
        ).toBe(true);

        const createdOrgRes = await runAsTestActor(feeEarner.id, () =>
          saveOrganisationRecord(
            { legalName: 'Allowed Org Ltd' },
            { byId: feeEarner.id },
          ),
        );
        expect(isActionDenied(createdOrgRes)).toBe(false);

        const linkDeniedCreate = await runAsTestActor(financeUser.id, () =>
          createOrUpdateLink(
            {
              personId: existingContact.id,
              organisationId: existingOrg.id,
              jobTitle: 'Director',
              department: '',
              roleWithinOrganisation: 'Director',
              contactRoleIds: [],
              isPrimaryContact: false,
              isCurrent: true,
              startDate: '2026-01-01',
              endDate: null,
              contactStatusId: null,
            },
            financeUser.id,
          ),
        );
        expect(isActionDenied(linkDeniedCreate)).toBe(true);

        const linkCreated = await runAsTestActor(feeEarner.id, () =>
          createOrUpdateLink(
            {
              personId: existingContact.id,
              organisationId: createdOrgRes.organisation.id,
              jobTitle: 'Director',
              department: '',
              roleWithinOrganisation: 'Director',
              contactRoleIds: [],
              isPrimaryContact: false,
              isCurrent: true,
              startDate: '2026-01-01',
              endDate: null,
              contactStatusId: null,
            },
            feeEarner.id,
          ),
        );
        expect(isActionDenied(linkCreated)).toBe(false);
        if (!isActionDenied(linkCreated)) {
          expect(
            isActionDenied(
              await runAsTestActor(financeUser.id, () =>
                createOrUpdateLink(
                  {
                    id: linkCreated.id,
                    personId: existingContact.id,
                    organisationId: createdOrgRes.organisation.id,
                    jobTitle: 'Updated Director',
                    department: '',
                    roleWithinOrganisation: 'Director',
                    contactRoleIds: [],
                    isPrimaryContact: false,
                    isCurrent: true,
                    startDate: '2026-01-01',
                    endDate: null,
                    contactStatusId: null,
                  },
                  financeUser.id,
                ),
              ),
            ),
          ).toBe(true);
          expect(
            isActionDenied(
              await runAsTestActor(financeUser.id, () =>
                deleteLink(linkCreated.id, financeUser.id),
              ),
            ),
          ).toBe(true);
          expect(
            isActionDenied(
              await runAsTestActor(feeEarner.id, () =>
                deleteLink(linkCreated.id, feeEarner.id),
              ),
            ),
          ).toBe(false);
        }

        // 2 (R252). saveOrganisationAction strips internalSystemStep so a user with contact:edit only cannot create an org
        riskOfficer.permissionOverrides = {
          grant: ['contact:edit'],
          revoke: ['contact:create'],
        };
        await getPartyRepository().putPerson(ctx, riskOfficer);
        setTestEntraSessionOverride({
          personId: riskOfficer.id,
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000003',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: riskOfficer.id,
          email: 'bethan.rees@notalawfirm.example',
          displayName: 'Bethan Rees',
          entraRoles: ['risk_compliance'],
          mappedRoles: ['risk_compliance'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const spoofedOrgCreate = await saveOrganisationAction(
          { legalName: 'Spoofed Conversion Org' },
          {
            internalSystemStep: 'enquiry_conversion',
          } as unknown as Parameters<typeof saveOrganisationAction>[1],
        );
        expect(isActionDenied(spoofedOrgCreate)).toBe(true);
        expect(spoofedOrgCreate.errors?.permission).toMatch(/contact:create/);
        riskOfficer.permissionOverrides = undefined;
        await getPartyRepository().putPerson(ctx, riskOfficer);
        setTestEntraSessionOverride(undefined);

        // 3. record:merge on dismissDuplicateMatch and executeMerge
        const secondOrgRes = await runAsTestActor(feeEarner.id, () =>
          saveOrganisationRecord(
            { legalName: 'Duplicate Org Ltd' },
            { byId: feeEarner.id },
          ),
        );
        expect(
          isActionDenied(
            await runAsTestActor(feeEarner.id, () =>
              dismissDuplicateMatch(
                'organisation',
                createdOrgRes.organisation.id,
                secondOrgRes.organisation.id,
                feeEarner.id,
              ),
            ),
          ),
        ).toBe(true);
        expect(
          isActionDenied(
            await runAsTestActor(feeEarner.id, () =>
              executeMerge(
                'organisation',
                createdOrgRes.organisation.id,
                secondOrgRes.organisation.id,
                feeEarner.id,
              ),
            ),
          ),
        ).toBe(true);
        expect(
          isActionDenied(
            await runAsTestActor(riskOfficer.id, () =>
              dismissDuplicateMatch(
                'organisation',
                createdOrgRes.organisation.id,
                secondOrgRes.organisation.id,
                riskOfficer.id,
              ),
            ),
          ),
        ).toBe(false);

        // 4. Refusals by permission key on assignEnquiryRecord, closeEnquiryRecord, logEnquiryContactRecord, sendEnquiryEmailRecord
        const allEnquiries = await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx);
        const openEnq = allEnquiries.find((e) => e.status === 'New' || e.status === 'Assigned')!;
        financeUser.permissionOverrides = {
          grant: [],
          revoke: ['enquiry:assign'],
        };
        await getPartyRepository().putPerson(ctx, financeUser);
        expect(
          isActionDenied(
            await runAsTestActor(financeUser.id, () =>
              assignEnquiryRecord(openEnq.id, feeEarner.id, null, financeUser.id),
            ),
          ),
        ).toBe(true);
        financeUser.permissionOverrides = undefined;
        await getPartyRepository().putPerson(ctx, financeUser);
        expect(
          isActionDenied(
            await runAsTestActor(financeUser.id, () =>
              closeEnquiryRecord(
                openEnq.id,
                { targetStatus: 'Declined', closeNotes: 'Denied close' },
                financeUser.id,
              ),
            ),
          ),
        ).toBe(true);
        expect(
          isActionDenied(
            await runAsTestActor(financeUser.id, () =>
              logEnquiryContactRecord(
                openEnq.id,
                { method: 'Phone', outcome: 'Spoke', note: 'Denied log' },
                financeUser.id,
              ),
            ),
          ),
        ).toBe(true);
        expect(
          isActionDenied(
            await runAsTestActor(financeUser.id, () =>
              sendEnquiryEmailRecord(
                openEnq.id,
                {
                  to: 'prospect@notalawfirm.example',
                  subject: 'Test',
                  bodyHtml: '<p>Test</p>',
                  bodyText: 'Test',
                },
                financeUser.id,
              ),
            ),
          ),
        ).toBe(true);

        // 5 (R264, R292). saveEnquiryRecord refuses status or assignment changes on an existing non-draft enquiry
        // even when the actor holds enquiry:edit and only the specific action permission is revoked
        openEnq.assignedToId = feeEarner.id;
        await getIntakeQuoteRepository().putEnquiry(ctx, openEnq);
        let closedEnq = allEnquiries.find((e) => e.id !== openEnq.id)!;
        closedEnq.status = 'Declined';
        closedEnq.assignedToId = feeEarner.id;
        await getIntakeQuoteRepository().putEnquiry(ctx, closedEnq);

        await runAsTestActor(feeEarner.id, async () => {
          // 5a. Actor with enquiry:edit but enquiry:reopen revoked cannot reopen a closed enquiry via saveEnquiryRecord
          feeEarner.permissionOverrides = {
            grant: ['enquiry:edit', 'enquiry:close', 'enquiry:assign'],
            revoke: ['enquiry:reopen'],
          };
          await getPartyRepository().putPerson(ctx, feeEarner);
          const bypassReopenRes = await saveEnquiryRecord(
            { status: 'Assigned', summary: closedEnq.summary },
            { id: closedEnq.id, byId: feeEarner.id },
          );
          expect(isActionDenied(bypassReopenRes)).toBe(true);
          if (isActionDenied(bypassReopenRes)) {
            expect(bypassReopenRes.code).toBe('FORBIDDEN');
            expect(bypassReopenRes.message).toMatch(/Use the assign, close, or reopen actions/i);
          }

          // 5b. Actor with enquiry:edit but enquiry:close revoked cannot close an open enquiry via saveEnquiryRecord
          feeEarner.permissionOverrides = {
            grant: ['enquiry:edit', 'enquiry:reopen', 'enquiry:assign'],
            revoke: ['enquiry:close'],
          };
          await getPartyRepository().putPerson(ctx, feeEarner);
          const bypassCloseRes = await saveEnquiryRecord(
            { status: 'Declined', summary: openEnq.summary },
            { id: openEnq.id, byId: feeEarner.id },
          );
          expect(isActionDenied(bypassCloseRes)).toBe(true);
          if (isActionDenied(bypassCloseRes)) {
            expect(bypassCloseRes.code).toBe('FORBIDDEN');
            expect(bypassCloseRes.message).toMatch(/Use the assign, close, or reopen actions/i);
          }

          // 5c. Actor with enquiry:edit but enquiry:assign revoked cannot change assignedToId or assignedTeamId via saveEnquiryRecord
          feeEarner.permissionOverrides = {
            grant: ['enquiry:edit', 'enquiry:reopen', 'enquiry:close'],
            revoke: ['enquiry:assign'],
          };
          await getPartyRepository().putPerson(ctx, feeEarner);
          const bypassAssignUserRes = await saveEnquiryRecord(
            { assignedToId: 'P-000001', summary: openEnq.summary },
            { id: openEnq.id, byId: feeEarner.id },
          );
          expect(isActionDenied(bypassAssignUserRes)).toBe(true);
          if (isActionDenied(bypassAssignUserRes)) {
            expect(bypassAssignUserRes.code).toBe('FORBIDDEN');
            expect(bypassAssignUserRes.message).toMatch(/Use the assign, close, or reopen actions/i);
          }
          const bypassAssignTeamRes = await saveEnquiryRecord(
            { assignedTeamId: 'TM-999999', summary: openEnq.summary },
            { id: openEnq.id, byId: feeEarner.id },
          );
          expect(isActionDenied(bypassAssignTeamRes)).toBe(true);
          if (isActionDenied(bypassAssignTeamRes)) {
            expect(bypassAssignTeamRes.code).toBe('FORBIDDEN');
            expect(bypassAssignTeamRes.message).toMatch(/Use the assign, close, or reopen actions/i);
          }
          feeEarner.permissionOverrides = undefined;
          await getPartyRepository().putPerson(ctx, feeEarner);

          // 5d (R292 positive control). A Draft enquiry can still be routed through saveEnquiryRecord with asDraft: false, status, assignedToId, and assignedTeamId
          const draftToRouteCreateRes = await saveEnquiryRecord(
            {
              firstName: 'Route',
              lastName: 'FromDraft',
              email: 'route.fromdraft@notalawfirm.example',
              phone: '029 2000 1234',
              channelId: openEnq.channelId,
              practiceAreaId: openEnq.practiceAreaId,
              summary: 'Draft enquiry ready for routing',
              notes: 'Initial notes for routing from draft',
              urgencyId: openEnq.urgencyId,
              privacyNoticeGiven: true,
            },
            { asDraft: true, byId: feeEarner.id },
          );
          expect(isActionDenied(draftToRouteCreateRes)).toBe(false);
          expect(draftToRouteCreateRes.enquiry?.status).toBe('Draft');
          const targetTeamId = store.teams[0]!.id;
          const routedFromDraftRes = await saveEnquiryRecord(
            {
              status: 'Assigned',
              assignedToId: feeEarner.id,
              assignedTeamId: targetTeamId,
            },
            { id: draftToRouteCreateRes.enquiry!.id, asDraft: false, byId: feeEarner.id },
          );
          expect(isActionDenied(routedFromDraftRes)).toBe(false);
          expect(routedFromDraftRes.enquiry?.status).toBe('Assigned');
          expect(routedFromDraftRes.enquiry?.assignedToId).toBe(feeEarner.id);
          expect(routedFromDraftRes.enquiry?.assignedTeamId).toBe(targetTeamId);

          // 6 (R267, R268, R293, R299). Automatic enquiry assignment inside saveTaskRecord requires enquiry:assign and skips Draft and closed enquiries
          const draftEnqRes = await saveEnquiryRecord(
            { firstName: 'Draft', lastName: 'Enquiry', summary: 'Draft summary' },
            { asDraft: true, byId: feeEarner.id },
          );
          let draftEnq = draftEnqRes.enquiry!;
          const draftTaskRes = await saveTaskRecord(
            {
              title: 'Task on draft enquiry',
              dueAt: '2026-12-01',
              assignedPersonId: feeEarner.id,
              linkedRecords: [{ recordType: 'enquiry', recordId: draftEnq.id }],
            },
            feeEarner.id,
          );
          expect(isActionDenied(draftTaskRes)).toBe(false);
          expect(draftTaskRes.task?.id).toBeTruthy();
          expect(draftTaskRes.task?.linkedRecords).toEqual([
            { recordType: 'enquiry', recordId: draftEnq.id },
          ]);
          draftEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, draftEnq.id, { includeRestricted: true }))!;
          expect(draftEnq.status).toBe('Draft');
          expect(draftEnq.assignedToId).toBeNull();

          // Closed (Declined) unassigned enquiry is not auto-assigned or reopened when a task is linked to it (R293, R299)
          closedEnq.status = 'Declined';
          closedEnq.assignedToId = null;
          await getIntakeQuoteRepository().putEnquiry(ctx, closedEnq);
          const closedTaskRes = await saveTaskRecord(
            {
              title: 'Task on declined enquiry',
              dueAt: '2026-12-01',
              assignedPersonId: feeEarner.id,
              linkedRecords: [{ recordType: 'enquiry', recordId: closedEnq.id }],
            },
            feeEarner.id,
          );
          expect(isActionDenied(closedTaskRes)).toBe(false);
          expect(closedTaskRes.task?.id).toBeTruthy();
          expect(closedTaskRes.task?.linkedRecords).toEqual([
            { recordType: 'enquiry', recordId: closedEnq.id },
          ]);
          closedEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, closedEnq.id, { includeRestricted: true }))!;
          expect(closedEnq.status).toBe('Declined');
          expect(closedEnq.assignedToId).toBeNull();

          let routedNewEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, openEnq.id, { includeRestricted: true }))!;
          routedNewEnq.status = 'New';
          routedNewEnq.assignedToId = null;
          await getIntakeQuoteRepository().putEnquiry(ctx, routedNewEnq);

          // Actor without enquiry:assign does not auto-assign the enquiry
          feeEarner.permissionOverrides = {
            grant: [],
            revoke: ['enquiry:assign'],
          };
          await getPartyRepository().putPerson(ctx, feeEarner);
          await saveTaskRecord(
            {
              title: 'Task without enquiry:assign',
              dueAt: '2026-12-01',
              assignedPersonId: feeEarner.id,
              linkedRecords: [{ recordType: 'enquiry', recordId: routedNewEnq.id }],
            },
            feeEarner.id,
          );
          routedNewEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, openEnq.id, { includeRestricted: true }))!;
          expect(routedNewEnq.assignedToId).toBeNull();
          expect(routedNewEnq.status).toBe('New');

          // Actor with enquiry:assign auto-assigns the routed New enquiry
          feeEarner.permissionOverrides = undefined;
          await getPartyRepository().putPerson(ctx, feeEarner);
          await saveTaskRecord(
            {
              title: 'Task with enquiry:assign',
              dueAt: '2026-12-01',
              assignedPersonId: feeEarner.id,
              linkedRecords: [{ recordType: 'enquiry', recordId: routedNewEnq.id }],
            },
            feeEarner.id,
          );
          routedNewEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, openEnq.id, { includeRestricted: true }))!;
          expect(routedNewEnq.assignedToId).toBe(feeEarner.id);
          expect(routedNewEnq.status).toBe('Assigned');
        });
      } finally {
        setTestEntraSessionOverride(null);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('enforces target-specific permissions on addNoteToRecord (restricted matter and employee record)', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const ctx = testDataResetContext();
        const wallMatter = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx))[0]!;
        wallMatter.hasEthicalWall = true;
        wallMatter.restrictedAccessUserIds = ['P-000001'];
        wallMatter.responsiblePartnerId = 'P-000001';
        wallMatter.supervisingPartnerId = 'P-000001';
        wallMatter.leadFeeEarnerId = 'P-000001';
        wallMatter.teamMemberIds = [];
        await getMatterRepository().putMatter(ctx, wallMatter, { expectedRowVersion: null });

        // Fee earner P-000002 holds matter:edit and contact:edit, but cannot view wallMatter or edit employees
        const noteOnRestrictedMatter = await runAsTestActor('P-000002', () =>
          addNoteToRecord(
            'matter',
            wallMatter.id,
            'Should fail on walled matter',
            'P-000002',
          ),
        );
        expect(isActionDenied(noteOnRestrictedMatter)).toBe(true);

        const noteOnEmployeeWithoutHrPerm = await runAsTestActor('P-000002', () =>
          addNoteToRecord(
            'person',
            'P-000001',
            'Should fail on employee record without employee:edit_core',
            'P-000002',
          ),
        );
        expect(isActionDenied(noteOnEmployeeWithoutHrPerm)).toBe(true);
      } finally {
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });
  });

  describe('21. S0-07 Conflict Fixes: Quote Conversion (B5), Enquiry Conversion, and Extended Conflict Search (B7, Item 1a)', () => {
    it('denies enquiry conversion and quote conversion without matter:create and creates nothing', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();
        const peopleBefore = (await getPartyRepository().listAllPeople(ctx)).length;
        const orgsBefore = (await getPartyRepository().listAllOrganisations(ctx)).length;
        const linksBefore = (await getPartyRepository().listAllLinks(ctx)).length;

        // Finance user (P-000009) lacks matter:create
        setTestEntraSessionOverride({
          personId: 'P-000009',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000009',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000009',
          email: 'gethin.powell@notalawfirm.example',
          displayName: 'Gethin Powell',
          entraRoles: ['finance'],
          mappedRoles: ['finance'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });

        const allEnquiries = await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx);
        const allQuotes = await getIntakeQuoteRepository().listAllQuotesUnfiltered(ctx);
        const enqId = allEnquiries.find((e) => e.status !== 'Draft')!.id;
        const enqActionRes = await prepareEnquiryConversionAction(enqId, {
          createForBusiness: true,
        });
        expect(isActionDenied(enqActionRes)).toBe(true);
        if (isActionDenied(enqActionRes)) {
          expect(enqActionRes.code).toBe('FORBIDDEN');
        }
        const enqSvcRes = await prepareEnquiryConversion(
          enqId,
          { createForBusiness: true },
          'P-000009',
        );
        expect(isActionDenied(enqSvcRes)).toBe(true);

        const quoteId = allQuotes[0]!.id;
        const quoteActionRes = await prepareQuoteConversionAction(quoteId);
        expect(isActionDenied(quoteActionRes)).toBe(true);
        const quoteSvcRes = await prepareQuoteConversionRecord(quoteId, 'P-000009');
        expect(isActionDenied(quoteSvcRes)).toBe(true);

        expect((await getPartyRepository().listAllPeople(ctx)).length).toBe(peopleBefore);
        expect((await getPartyRepository().listAllOrganisations(ctx)).length).toBe(orgsBefore);
        expect((await getPartyRepository().listAllLinks(ctx)).length).toBe(linksBefore);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('blocks quote conversion on a high-severity conflict hit (creating nothing), and when clear creates records with outcome-derived conflict status, conflictDecision, and audit entry (B5)', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();
        await runAsTestActor('P-000001', async () => {
          // Find an opposing party on an existing matter to trigger a high-severity hit
          const allMatters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
          const matterWithOpponent = allMatters.find(
            (m) =>
              !m.isStaffMatter &&
              !m.hasEthicalWall &&
              m.parties.some((p) => p.role === 'Opponent' || p.role === 'Counterparty'),
          )!;
          const opponentParty = matterWithOpponent.parties.find(
            (p) => p.role === 'Opponent' || p.role === 'Counterparty',
          )!;

          // 1. Create a prospect quote for that opposing party
          const blockedQuoteRes = await saveQuoteRecord(
            {
              clientType: 'prospect',
              prospectName: 'Gareth OpponentContact',
              prospectOrganisationName: opponentParty.name,
              prospectEmail: 'gareth@opponent.example',
              practiceAreaId: matterWithOpponent.practiceAreaId,
              scope: 'Blocked quote scope',
              feeBasis: 'Fixed fee',
              feeAmountExVat: 2500,
            },
            { byId: 'P-000001' },
          );
          expect(blockedQuoteRes.quote).toBeDefined();
          const blockedQuote = blockedQuoteRes.quote!;

          const peopleBeforeBlock = (await getPartyRepository().listAllPeople(ctx)).length;
          const orgsBeforeBlock = (await getPartyRepository().listAllOrganisations(ctx)).length;
          const linksBeforeBlock = (await getPartyRepository().listAllLinks(ctx)).length;

          const blockedConv = await prepareQuoteConversionRecord(blockedQuote.id, 'P-000001');
          expect(blockedConv.ok).toBe(false);
          expect(blockedConv.conflictBlocked).toBe(true);
          expect(blockedConv.conflictReasons?.length).toBeGreaterThan(0);
          // Nothing created when blocked
          expect((await getPartyRepository().listAllPeople(ctx)).length).toBe(peopleBeforeBlock);
          expect((await getPartyRepository().listAllOrganisations(ctx)).length).toBe(orgsBeforeBlock);
          expect((await getPartyRepository().listAllLinks(ctx)).length).toBe(linksBeforeBlock);

          // 2. Create a clean prospect quote -> creates person, organisation (Cleared), conflictDecision, and audit entry
          const cleanQuoteRes = await saveQuoteRecord(
            {
              clientType: 'prospect',
              prospectName: 'Seren CleanProspect',
              prospectOrganisationName: 'Solaris Clean Ventures Ltd',
              prospectEmail: 'seren@solaris-clean.example',
              practiceAreaId: matterWithOpponent.practiceAreaId,
              scope: 'Clean quote scope',
              feeBasis: 'Fixed fee',
              feeAmountExVat: 3000,
            },
            { byId: 'P-000001' },
          );
          const cleanQuote = cleanQuoteRes.quote!;
          const cleanConv = await prepareQuoteConversionRecord(cleanQuote.id, 'P-000001');
          expect(cleanConv.ok).toBe(true);
          expect(cleanConv.clientId).toBeDefined();
          expect(cleanConv.instructingContactId).toBeDefined();

          const createdOrg = (await getPartyRepository().getOrganisationById<import('@/domain/types').Organisation>(
            ctx,
            cleanConv.clientId!,
          ))!;
          expect(createdOrg).toBeDefined();
          expect(createdOrg.conflictDecision).toBeDefined();
          expect(createdOrg.conflictDecision?.outcome).toBe('Cleared');
          expect(createdOrg.conflictDecision?.decidedById).toBe('P-000001');
          expect(createdOrg.conflictDecision?.searchedSources).toEqual([
            ...CONFLICT_SEARCHED_SOURCES,
          ]);
          expect(
            (await auditSinceTestStart()).some(
              (a) =>
                a.recordType === 'organisation' &&
                a.recordId === createdOrg.id &&
                a.action === 'conflict-decision' &&
                a.field?.includes('Conflict check decision recorded on quote conversion'),
            ),
          ).toBe(true);

          // 2b. R254: An existing organisation set to "Conflict – declined" stays declined and blocks quote conversion
          const declinedStatusId = 'conflict_status.conflict_declined';
          const clearedWithConsentStatusId = 'conflict_status.cleared_with_consent';

          const declinedOrg = (await saveOrganisationRecord(
            {
              legalName: 'Declined Existing Org Ltd',
              conflictStatusId: declinedStatusId,
              conflictReference: 'CR-KEEP-DECLINED',
            },
            { byId: 'P-000001' },
          )).organisation!;
          expect(declinedOrg.conflictStatusId).toBe(declinedStatusId);

          const declinedOrgQuote = (await saveQuoteRecord(
            {
              clientType: 'existing',
              linkedOrganisationId: declinedOrg.id,
              practiceAreaId: matterWithOpponent.practiceAreaId,
              scope: 'Quote for declined existing org',
              feeBasis: 'Fixed fee',
              feeAmountExVat: 1800,
            },
            { byId: 'P-000001' },
          )).quote!;
          const declinedOrgConv = await prepareQuoteConversionRecord(declinedOrgQuote.id, 'P-000001');
          expect(declinedOrgConv.ok).toBe(false);
          expect(declinedOrgConv.conflictBlocked).toBe(true);
          const declinedOrgAfter = (await getPartyRepository().getOrganisationById<
            import('@/domain/types').Organisation
          >(ctx, declinedOrg.id))!;
          expect(declinedOrgAfter).toBeDefined();
          expect(declinedOrgAfter.conflictStatusId).toBe(declinedStatusId);
          expect(declinedOrgAfter.conflictReference).toBe('CR-KEEP-DECLINED');

          // 2c. R254: An existing organisation set to "Cleared with consent" keeps its status after a successful quote conversion
          const consentOrg = (await saveOrganisationRecord(
            {
              legalName: 'Consent Existing Org Ltd',
              conflictStatusId: clearedWithConsentStatusId,
              conflictReference: 'CR-KEEP-CONSENT',
            },
            { byId: 'P-000001' },
          )).organisation!;
          const consentOrgQuote = (await saveQuoteRecord(
            {
              clientType: 'existing',
              linkedOrganisationId: consentOrg.id,
              practiceAreaId: matterWithOpponent.practiceAreaId,
              scope: 'Quote for cleared-with-consent existing org',
              feeBasis: 'Fixed fee',
              feeAmountExVat: 2200,
            },
            { byId: 'P-000001' },
          )).quote!;
          const consentOrgConv = await prepareQuoteConversionRecord(consentOrgQuote.id, 'P-000001');
          expect(consentOrgConv.ok).toBe(true);
          const consentOrgAfter = (await getPartyRepository().getOrganisationById<
            import('@/domain/types').Organisation
          >(ctx, consentOrg.id))!;
          expect(consentOrgAfter).toBeDefined();
          expect(consentOrgAfter.conflictStatusId).toBe(clearedWithConsentStatusId);
          expect(consentOrgAfter.conflictReference).toBe('CR-KEEP-CONSENT');
          expect(
            (await auditSinceTestStart()).some(
              (a) =>
                a.recordType === 'quote' &&
                a.recordId === consentOrgQuote.id &&
                a.action === 'conflict-decision',
            ),
          ).toBe(true);

          // 2d. R255: A quote with a non-blocking amber warning (private client whose employer is an existing client) converts without blocking
          const existingClientOrgId = matterWithOpponent.clientId;
          const privateClientEmployee = (await savePersonRecord(
            {
              firstName: 'Nia',
              surname: 'AmberWarningClient',
            },
            { byId: 'P-000001' },
          )).person!;
          await getPartyRepository().putLink(ctx, {
            id: 'L-R255-AMBER',
            personId: privateClientEmployee.id,
            organisationId: existingClientOrgId,
            jobTitle: 'Analyst',
            department: 'Operations',
            roleWithinOrganisation: 'Employee',
            contactRoleIds: [],
            isPrimaryContact: false,
            isCurrent: true,
            startDate: '2025-01-01',
            endDate: null,
            contactStatusId: null,
            createdById: 'P-000001',
            createdAt: '2025-01-01T09:00:00Z',
            updatedById: 'P-000001',
            updatedAt: '2025-01-01T09:00:00Z',
          });
          const amberQuote = (await saveQuoteRecord(
            {
              clientType: 'existing',
              linkedPersonId: privateClientEmployee.id,
              practiceAreaId: matterWithOpponent.practiceAreaId,
              scope: 'Private client quote with amber employer link',
              feeBasis: 'Fixed fee',
              feeAmountExVat: 1500,
            },
            { byId: 'P-000001' },
          )).quote!;
          const amberConv = await prepareQuoteConversionRecord(amberQuote.id, 'P-000001');
          expect(amberConv.ok).toBe(true);
          expect(amberConv.conflictBlocked).toBeFalsy();
          expect(amberConv.conflictWarnings?.length).toBeGreaterThan(0);
          expect(amberConv.conflictWarnings?.[0]).toContain('linked to');
          const amberAudit = (await auditSinceTestStart()).find(
            (a) =>
              a.recordType === 'quote' &&
              a.recordId === amberQuote.id &&
              a.action === 'conflict-decision',
          );
          expect(amberAudit).toBeDefined();
          expect(amberAudit?.newValue).toContain('Potential conflict');

          // 2e. R297: A quote matching a declined organisation by name (without linkedOrganisationId) does NOT block,
          // emits the non-blocking warning even when the declined organisation is listed second among same-named organisations,
          // and sets the new prospect organisation's conflictDecision.outcome to 'Potential conflict'
          await saveOrganisationRecord(
            {
              legalName: 'Declined Existing Org Ltd',
              conflictStatusId: 'conflict_status.cleared',
              conflictReference: 'CR-CLEARED-FIRST',
            },
            { byId: 'P-000001' },
          );

          const declinedByNameQuote = (await saveQuoteRecord(
            {
              clientType: 'prospect',
              prospectName: 'Dafydd NameMatch',
              prospectOrganisationName: 'Declined Existing Org Ltd',
              practiceAreaId: matterWithOpponent.practiceAreaId,
              scope: 'Quote matching declined org by name',
              feeBasis: 'Fixed fee',
              feeAmountExVat: 1900,
            },
            { byId: 'P-000001' },
          )).quote!;
          const declinedByNameConv = await prepareQuoteConversionRecord(
            declinedByNameQuote.id,
            'P-000001',
          );
          expect(declinedByNameConv.ok).toBe(true);
          expect(declinedByNameConv.conflictBlocked).toBeFalsy();
          expect(declinedByNameConv.conflictWarnings).toContain(
            "An organisation with this name has conflict status 'Conflict – declined'. Check whether it is the same client.",
          );
          const createdSameNameProspectOrg = (await getPartyRepository().getOrganisationById<import('@/domain/types').Organisation>(
            ctx,
            declinedByNameConv.clientId!,
          ))!;
          expect(createdSameNameProspectOrg.conflictDecision?.outcome).toBe('Potential conflict');
          expect(createdSameNameProspectOrg.conflictDecision?.matchesCount).toBe(0);
          // R312: Quote conversion with a warning stores it on conflictDecision.warnings
          const reloadedDeclinedByNameQuote = (await getIntakeQuoteRepository().getQuoteById(ctx, declinedByNameQuote.id, { includeRestricted: true }))!;
          const reloadedAmberQuote = (await getIntakeQuoteRepository().getQuoteById(ctx, amberQuote.id, { includeRestricted: true }))!;
          expect(reloadedDeclinedByNameQuote.conflictDecision?.warnings).toContain(
            "An organisation with this name has conflict status 'Conflict – declined'. Check whether it is the same client.",
          );
          expect(reloadedAmberQuote.conflictDecision?.warnings).toEqual(
            amberConv.conflictWarnings,
          );

          // Linked declined organisation still hard-blocks
          const linkedDeclinedRecheck = await prepareQuoteConversionRecord(declinedOrgQuote.id, 'P-000001');
          expect(linkedDeclinedRecheck.ok).toBe(false);
          expect(linkedDeclinedRecheck.conflictBlocked).toBe(true);

          // 3. Enquiry conversion for a new business also records conflictDecision and audit entry, and keeps conflictDecision on the converted matter (R304)
          const allEnquiries = await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx);
          const templateEnq = allEnquiries.find((e) => e.status !== 'Draft')!;

          // 3a. R307: An enquiry linked to a declined organisation is blocked on conversion, while an unlinked enquiry matching a declined organisation by name converts with the warning in conflictWarnings
          const linkedDeclinedEnq = (await saveEnquiryRecord(
            {
              channelId: templateEnq.channelId,
              firstName: 'Owain',
              lastName: 'DeclinedLinkedCaller',
              callingOnBehalfOf: declinedOrg.legalName,
              linkedOrganisationId: declinedOrg.id,
              email: 'owain@declined-linked.example',
              phone: '029 2018 0771',
              preferredContactMethodId: templateEnq.preferredContactMethodId,
              sourceId: templateEnq.sourceId,
              practiceAreaId: matterWithOpponent.practiceAreaId,
              summary: 'Enquiry linked to declined organisation',
              notes: 'High-level notes for linked declined organisation enquiry conversion test.',
              otherPartiesNamed: '',
              urgencyId: templateEnq.urgencyId,
              privacyNoticeGiven: true,
            },
            { byId: 'P-000001', asDraft: false },
          )).enquiry!;
          const linkedDeclinedEnqConv = await prepareEnquiryConversion(
            linkedDeclinedEnq.id,
            { useOrganisationId: declinedOrg.id, createForBusiness: true },
            'P-000001',
          );
          expect(linkedDeclinedEnqConv.ok).toBe(false);
          expect(linkedDeclinedEnqConv.conflictBlocked).toBe(true);
          expect(linkedDeclinedEnqConv.conflictReasons).toContain(
            'Client organisation has conflict status "Conflict – declined".',
          );
          expect(
            (await auditSinceTestStart()).some(
              (a) =>
                a.recordType === 'enquiry' &&
                a.recordId === linkedDeclinedEnq.id &&
                a.action === 'conflict-decision' &&
                a.field === 'Enquiry conversion blocked by conflict check',
            ),
          ).toBe(true);

          const declinedEnqOrg = (await saveOrganisationRecord(
            {
              legalName: 'Declined Enquiry Org Ltd',
              conflictStatusId: declinedStatusId,
              conflictReference: 'CR-ENQ-DECLINED',
            },
            { byId: 'P-000001' },
          )).organisation!;
          let unlinkedDeclinedNameEnq = (await saveEnquiryRecord(
            {
              channelId: templateEnq.channelId,
              firstName: 'Carys',
              lastName: 'DeclinedNameCaller',
              callingOnBehalfOf: declinedEnqOrg.legalName,
              email: 'carys@declined-name.example',
              phone: '029 2018 0772',
              preferredContactMethodId: templateEnq.preferredContactMethodId,
              sourceId: templateEnq.sourceId,
              practiceAreaId: matterWithOpponent.practiceAreaId,
              summary: 'Unlinked enquiry matching declined organisation by name',
              notes: 'High-level notes for unlinked declined organisation name match enquiry test.',
              otherPartiesNamed: '',
              urgencyId: templateEnq.urgencyId,
              privacyNoticeGiven: true,
            },
            { byId: 'P-000001', asDraft: false },
          )).enquiry!;
          const unlinkedDeclinedNameEnqConv = await prepareEnquiryConversion(
            unlinkedDeclinedNameEnq.id,
            { createForBusiness: true },
            'P-000001',
          );
          expect(unlinkedDeclinedNameEnqConv.ok).toBe(true);
          expect(unlinkedDeclinedNameEnqConv.conflictBlocked).toBeFalsy();
          expect(unlinkedDeclinedNameEnqConv.conflictWarnings).toContain(
            "An organisation with this name has conflict status 'Conflict – declined'. Check whether it is the same client.",
          );
          unlinkedDeclinedNameEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, unlinkedDeclinedNameEnq.id, { includeRestricted: true }))!;
          expect(unlinkedDeclinedNameEnq.conflictDecision?.outcome).toBe('Potential conflict');
          expect(unlinkedDeclinedNameEnq.conflictDecision?.matchesCount).toBe(0);
          // R312: Enquiry conversion with a warning stores it on conflictDecision.warnings
          expect(unlinkedDeclinedNameEnq.conflictDecision?.warnings).toEqual(
            unlinkedDeclinedNameEnqConv.conflictWarnings,
          );
          // R312: A user who cannot see the enquiry gets no warnings from the snapshot used by /matters/new
          const restrictedMatter = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx))[0]!;
          const savedMatterSnap = structuredClone(restrictedMatter);
          const prevConvertedMatterId = unlinkedDeclinedNameEnq.convertedMatterId;
          restrictedMatter.isStaffMatter = true;
          restrictedMatter.restrictedAccessUserIds = ['P-000001'];
          restrictedMatter.responsiblePartnerId = 'P-000001';
          restrictedMatter.supervisingPartnerId = 'P-000001';
          restrictedMatter.leadFeeEarnerId = 'P-000001';
          restrictedMatter.teamMemberIds = [];
          await getMatterRepository().putMatter(ctx, restrictedMatter, { expectedRowVersion: null });
          unlinkedDeclinedNameEnq.convertedMatterId = restrictedMatter.id;
          await getIntakeQuoteRepository().putEnquiry(ctx, unlinkedDeclinedNameEnq);
          try {
            const [nonParticipantEnquiries, nonParticipantEnquiryDetail] =
              await runAsTestActor('P-000002', () =>
                Promise.all([
                  loadEnquiriesListPageData('P-000002', { pageSize: 200 }),
                  loadEnquiryDetailPageData('P-000002', unlinkedDeclinedNameEnq.id),
                ]),
              );
            const resolvedEnquiryForNonParticipant =
              nonParticipantEnquiries.enquiries.find(
                (e) => e.id === unlinkedDeclinedNameEnq.id,
              );
            expect(resolvedEnquiryForNonParticipant).toBeUndefined();
            expect(nonParticipantEnquiryDetail).toBeNull();
            expect(
              normaliseConversionConflictWarnings(
                resolvedEnquiryForNonParticipant?.conflictDecision?.warnings,
              ),
            ).toEqual([]);
          } finally {
            await getMatterRepository().putMatter(ctx, savedMatterSnap, { expectedRowVersion: null });
            unlinkedDeclinedNameEnq.convertedMatterId = prevConvertedMatterId;
            await getIntakeQuoteRepository().putEnquiry(ctx, unlinkedDeclinedNameEnq);
          }
          // R311: Shared helper turns conflictWarnings into the user-visible notice for toast and new-matter banner
          expect(
            formatConversionConflictWarningsNotice(
              unlinkedDeclinedNameEnqConv.conflictWarnings,
            ),
          ).toBe(
            "Conflict warning: An organisation with this name has conflict status 'Conflict – declined'. Check whether it is the same client.",
          );
          expect(
            formatConversionConflictWarningsNotice(declinedByNameConv.conflictWarnings),
          ).toContain(
            "Conflict warning: An organisation with this name has conflict status 'Conflict – declined'. Check whether it is the same client.",
          );
          expect(formatConversionConflictWarningsNotice(undefined)).toBeNull();
          expect(formatConversionConflictWarningsNotice([])).toBeNull();
          expect(
            normaliseConversionConflictWarnings([
              '  First warning  ',
              '',
              'First warning',
              'Second warning',
            ]),
          ).toEqual(['First warning', 'Second warning']);

          const cleanEnqRes = await saveEnquiryRecord(
            {
              channelId: templateEnq.channelId,
              firstName: 'Idris',
              lastName: 'ClearCaller',
              callingOnBehalfOf: 'Meridian Clear Holdings Ltd',
              email: 'idris@meridian-clear.example',
              phone: '029 2018 0999',
              preferredContactMethodId: templateEnq.preferredContactMethodId,
              sourceId: templateEnq.sourceId,
              practiceAreaId: matterWithOpponent.practiceAreaId,
              summary: 'Clean enquiry for conversion',
              notes: 'High-level notes for clean enquiry conversion test.',
              otherPartiesNamed: 'None',
              urgencyId: templateEnq.urgencyId,
              privacyNoticeGiven: true,
            },
            { byId: 'P-000001', asDraft: false },
          );
          const cleanEnq = cleanEnqRes.enquiry!;
          const enqConv = await prepareEnquiryConversion(
            cleanEnq.id,
            { createForBusiness: true },
            'P-000001',
          );
          expect(enqConv.ok).toBe(true);
          const enqCreatedOrg = (await getPartyRepository().getOrganisationById<import('@/domain/types').Organisation>(
            ctx,
            enqConv.clientId!,
          ))!;
          expect(enqCreatedOrg.conflictDecision).toBeDefined();
          expect(enqCreatedOrg.conflictDecision?.outcome).toBe('Cleared');
          expect(enqCreatedOrg.conflictDecision?.decidedById).toBe('P-000001');
          expect(enqCreatedOrg.conflictDecision?.searchedSources).toEqual([
            ...CONFLICT_SEARCHED_SOURCES,
          ]);
          expect(
            (await auditSinceTestStart()).some(
              (a) =>
                a.recordType === 'organisation' &&
                a.recordId === enqCreatedOrg.id &&
                a.action === 'conflict-decision',
            ),
          ).toBe(true);

          setTestEntraSessionOverride({
            personId: 'P-000001',
            tenantId: 'not-a-law-firm',
            oid: '00000000-0000-4000-8000-000000000001',
            tid: '11111111-2222-3333-4444-000000000000',
            sub: 'P-000001',
            email: 'glyn.morgan@notalawfirm.example',
            displayName: 'Glyn Morgan',
            entraRoles: ['managing_partner', 'admin'],
            mappedRoles: ['managing_partner', 'admin'],
            entraGroups: [],
            mfaVerified: true,
            amr: ['pwd', 'mfa'],
            authenticatedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          });
          const convertedMatterRes = await withPageActor(async () =>
            saveMatterRecord(
              {
                title: 'Meridian Clear Converted Matter',
                shortDescription: 'Matter created from enquiry conversion',
                clientId: enqConv.clientId!,
                instructingContactId: enqConv.instructingContactId,
                sourceEnquiryId: cleanEnq.id,
                practiceAreaId: matterWithOpponent.practiceAreaId,
                workTypeSubcategoryId: matterWithOpponent.workTypeSubcategoryId,
                matterTypeId: matterWithOpponent.matterTypeId,
                billingBasisId: matterWithOpponent.billingBasisId,
                jurisdictionGroupId: matterWithOpponent.jurisdictionGroupId,
                leadFeeEarnerId: 'P-000001',
                supervisingPartnerId: 'P-000001',
              },
              { byId: 'P-000001', saveMode: 'draft' },
            ),
          );
          expect(convertedMatterRes.matter?.conflictDecision).toBeDefined();
          expect(convertedMatterRes.matter?.conflictDecision?.outcome).toBe('Cleared');
          expect(convertedMatterRes.matter?.conflictDecision?.sourceRecordId).toBe(cleanEnq.id);

          // R308: Quote conversion conflictDecision is also carried onto matter.conflictDecision when opening a matter from a converted quote
          const convertedFromQuoteMatterRes = await withPageActor(async () =>
            saveMatterRecord(
              {
                title: 'Solaris Clean Quote Converted Matter',
                shortDescription: 'Matter created from quote conversion',
                clientId: cleanConv.clientId!,
                instructingContactId: cleanConv.instructingContactId,
                sourceQuoteId: cleanQuote.id,
                practiceAreaId: matterWithOpponent.practiceAreaId,
                workTypeSubcategoryId: matterWithOpponent.workTypeSubcategoryId,
                matterTypeId: matterWithOpponent.matterTypeId,
                billingBasisId: matterWithOpponent.billingBasisId,
                jurisdictionGroupId: matterWithOpponent.jurisdictionGroupId,
                leadFeeEarnerId: 'P-000001',
                supervisingPartnerId: 'P-000001',
              },
              { byId: 'P-000001', saveMode: 'draft' },
            ),
          );
          expect(convertedFromQuoteMatterRes.matter?.conflictDecision).toBeDefined();
          expect(convertedFromQuoteMatterRes.matter?.conflictDecision?.outcome).toBe('Cleared');
          expect(convertedFromQuoteMatterRes.matter?.conflictDecision?.sourceRecordId).toBe(
            cleanQuote.id,
          );
        });
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('finds hits from instructingContactId, billingContactId, additionalClientIds, and person–organisation links in both searches, records searchedSources, and redacts restricted matters in blocked reasons (B7)', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();

        // Create dedicated test records for the 4 new search sources
        const instrPerson = (
          await runAsTestActor('P-000001', () =>
            savePersonRecord(
              { firstName: 'Iolo', surname: 'InstructingHit' },
              { byId: 'P-000001' },
            ),
          )
        ).person;
        const billPerson = (
          await runAsTestActor('P-000001', () =>
            savePersonRecord(
              { firstName: 'Bryn', surname: 'BillingHit' },
              { byId: 'P-000001' },
            ),
          )
        ).person;
        const initialOrgs = await getPartyRepository().listAllOrganisations<import('@/domain/types').Organisation>(ctx);
        const addlClientOrg = initialOrgs[1]!;
        const employerOrg = initialOrgs[2]!;
        const linkedEmployeePerson = (
          await runAsTestActor('P-000001', () =>
            savePersonRecord(
              { firstName: 'Ceri', surname: 'LinkedToOpponentOrg' },
              { byId: 'P-000001' },
            ),
          )
        ).person;

        // Link Ceri to employerOrg
        await getPartyRepository().putLink(ctx, {
          id: 'L-S007-TEST',
          personId: linkedEmployeePerson.id,
          organisationId: employerOrg.id,
          jobTitle: 'Director',
          department: 'Board',
          roleWithinOrganisation: 'Director',
          contactRoleIds: [],
          isPrimaryContact: true,
          isCurrent: true,
          startDate: '2025-01-01',
          endDate: null,
          contactStatusId: null,
          createdById: 'P-000001',
          createdAt: '2025-01-01T09:00:00Z',
          updatedById: 'P-000001',
          updatedAt: '2025-01-01T09:00:00Z',
        });

        // Set up an existing visible matter with instructingContactId, billingContactId, additionalClientIds, and employerOrg as Opponent
        const initialMatters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
        const baseMatter = initialMatters.find(
          (m) => !m.isStaffMatter && !m.hasEthicalWall,
        )!;
        baseMatter.instructingContactId = instrPerson.id;
        baseMatter.billingContactId = billPerson.id;
        baseMatter.additionalClientIds = [addlClientOrg.id];
        baseMatter.parties.push({
          id: 'MP-S007-OPP',
          name: employerOrg.legalName,
          entityType: 'organisation',
          role: 'Opponent',
          linkedRecordId: employerOrg.id,
        });
        await getMatterRepository().putMatter(ctx, baseMatter, { expectedRowVersion: null });

        const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
        const allOrgs = await getPartyRepository().listAllOrganisations<import('@/domain/types').Organisation>(ctx);
        const allLinks = await getPartyRepository().listAllLinks<import('@/domain/types').PersonOrganisationLink>(ctx);
        let allMatters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);

        // Verify buildEffectiveConflictParties includes billingContactId
        const builtParties = buildEffectiveConflictParties({
          submittedParties: [],
          clientId: baseMatter.clientId,
          instructingContactId: instrPerson.id,
          billingContactId: billPerson.id,
          people: allPeople,
          organisations: allOrgs,
        });
        expect(builtParties.some((p) => p.linkedRecordId === billPerson.id)).toBe(true);

        // 1. searchMatterConflicts finds instructingContactId, billingContactId, additionalClientIds, and person–organisation links
        const allEnquiries = await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx);
        const matterMatches = searchMatterConflicts(
          {
            currentMatterId: null,
            parties: [
              {
                id: 'cp-1',
                name: `${instrPerson.firstName} ${instrPerson.surname}`,
                entityType: 'person',
                role: 'Opponent',
                linkedRecordId: null,
              },
              {
                id: 'cp-2',
                name: `${billPerson.firstName} ${billPerson.surname}`,
                entityType: 'person',
                role: 'Opponent',
                linkedRecordId: null,
              },
              {
                id: 'cp-3',
                name: addlClientOrg.legalName,
                entityType: 'organisation',
                role: 'Opponent',
                linkedRecordId: null,
              },
              {
                id: 'cp-4',
                name: `${linkedEmployeePerson.firstName} ${linkedEmployeePerson.surname}`,
                entityType: 'person',
                role: 'Client',
                linkedRecordId: linkedEmployeePerson.id,
                isClientFixed: true,
              },
            ],
            canReviewConditions: true,
          },
          {
            matters: allMatters,
            enquiries: allEnquiries,
            people: allPeople,
            organisations: allOrgs,
            links: allLinks,
            tenantId: 'not-a-law-firm',
            canView: () => true,
            canViewEnquiry: () => true,
          },
        );
        expect(
          matterMatches.some(
            (m) => m.partyId === 'cp-1' && m.whereFound.includes('Instructing contact'),
          ),
        ).toBe(true);
        expect(
          matterMatches.some(
            (m) => m.partyId === 'cp-2' && m.whereFound.includes('Billing contact'),
          ),
        ).toBe(true);
        expect(
          matterMatches.some(
            (m) => m.partyId === 'cp-3' && m.whereFound.includes('Client on'),
          ),
        ).toBe(true);
        expect(
          matterMatches.some(
            (m) =>
              m.partyId === 'cp-4' &&
              m.matchedRecordId === employerOrg.id &&
              m.matterId === baseMatter.id,
          ),
        ).toBe(true);

        // 2. runEnquiryConflictSearch finds all 4 sources and computeEnquiryConflictSnapshot records searchedSources
        const enqCheck = runEnquiryConflictSearch(
          {
            firstName: linkedEmployeePerson.firstName,
            lastName: linkedEmployeePerson.surname,
            callingOnBehalfOf: '',
            otherPartiesNamed: `${instrPerson.firstName} ${instrPerson.surname}, ${billPerson.firstName} ${billPerson.surname}, ${addlClientOrg.legalName}`,
            linkedPersonId: linkedEmployeePerson.id,
          },
          allPeople,
          allOrgs,
          allMatters,
          store.values,
          allEnquiries,
          null,
          allLinks,
          () => true,
          'not-a-law-firm',
        );
        expect(
          enqCheck.allConflicts.some((h) =>
            h.matchedFields.some((f) => f.includes('instructing contact')),
          ),
        ).toBe(true);
        expect(
          enqCheck.allConflicts.some((h) =>
            h.matchedFields.some((f) => f.includes('billing contact')),
          ),
        ).toBe(true);
        expect(
          enqCheck.otherPartyClientMatches.some((h) => h.recordId === addlClientOrg.id),
        ).toBe(true);
        expect(
          enqCheck.clientAgainstPartyMatches.some((h) =>
            h.matchedFields.some(
              (f) => f.includes('person–organisation link') || f.includes('linked organisation'),
            ),
          ),
        ).toBe(true);

        const snap = computeEnquiryConflictSnapshot(
          {
            firstName: linkedEmployeePerson.firstName,
            lastName: linkedEmployeePerson.surname,
            callingOnBehalfOf: '',
            otherPartiesNamed: addlClientOrg.legalName,
            email: '',
            phone: '',
            postcode: '',
            addressLine1: '',
            addressLine2: '',
          },
          allPeople,
          allOrgs,
          allMatters,
          store.values,
          {
            recordedAt: new Date().toISOString(),
            recordedById: 'P-000001',
            enquiries: allEnquiries,
            excludeEnquiryId: null,
            links: allLinks,
            canViewMatter: () => true,
            tenantId: 'not-a-law-firm',
          },
        );
        expect(snap.searchedInput.searchedSources).toEqual([...CONFLICT_SEARCHED_SOURCES]);

        // 3. Redaction of restricted matters in blocked reasons for an actor without access
        const restrictedMatter = allMatters.find((m) => m.id !== baseMatter.id)!;
        restrictedMatter.hasEthicalWall = true;
        restrictedMatter.restrictedAccessUserIds = ['P-000001'];
        restrictedMatter.responsiblePartnerId = 'P-000001';
        restrictedMatter.supervisingPartnerId = 'P-000001';
        restrictedMatter.leadFeeEarnerId = 'P-000001';
        restrictedMatter.teamMemberIds = [];
        restrictedMatter.title = 'Ultra Secret Restricted Acquisition';
        restrictedMatter.parties = [
          {
            id: 'MP-SECRET-OPP',
            name: 'Vanguard Secret Counterparty Ltd',
            entityType: 'organisation',
            role: 'Opponent',
            linkedRecordId: null,
          },
        ];
        await getMatterRepository().putMatter(ctx, restrictedMatter, { expectedRowVersion: null });
        allMatters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);

        const templateEnq = store.enquiries.find((e) => e.status !== 'Draft')!;
        const blockedEnqRes = await runAsTestActor('P-000002', () =>
          saveEnquiryRecord(
            {
              channelId: templateEnq.channelId,
              firstName: 'Evan',
              lastName: 'BlockedCaller',
              callingOnBehalfOf: 'Vanguard Secret Counterparty Ltd',
              email: 'evan@vanguard.example',
              phone: '029 2018 0777',
              preferredContactMethodId: templateEnq.preferredContactMethodId,
              sourceId: templateEnq.sourceId,
              practiceAreaId: baseMatter.practiceAreaId,
              summary: 'Enquiry hitting restricted matter',
              notes: 'High-level notes for restricted matter hit test.',
              otherPartiesNamed: 'None',
              urgencyId: templateEnq.urgencyId,
              privacyNoticeGiven: true,
            },
            { byId: 'P-000002', asDraft: false },
          ),
        );
        const blockedEnq = blockedEnqRes.enquiry!;
        // R280 (R258 follow-up): Quick conflict check recorded audit entry uses action 'conflict-decision' in both main and draft paths
        const mainQuickAudit = (await auditSinceTestStart()).find(
          (a) =>
            a.recordType === 'enquiry' &&
            a.recordId === blockedEnq.id &&
            a.field === 'Quick conflict check recorded',
        );
        expect(mainQuickAudit).toBeDefined();
        expect(mainQuickAudit?.action).toBe('conflict-decision');

        const draftCheckEnq = (
          await runAsTestActor('P-000002', () =>
            saveEnquiryRecord(
              {
                channelId: templateEnq.channelId,
                firstName: 'Draft',
                lastName: 'AuditCaller',
                practiceAreaId: baseMatter.practiceAreaId,
                summary: 'Draft enquiry conflict audit test',
                urgencyId: templateEnq.urgencyId,
              },
              { byId: 'P-000002', asDraft: true },
            ),
          )
        ).enquiry!;
        const draftQuickAudit = (await auditSinceTestStart()).find(
          (a) =>
            a.recordType === 'enquiry' &&
            a.recordId === draftCheckEnq.id &&
            a.field === 'Quick conflict check recorded',
        );
        expect(draftQuickAudit).toBeDefined();
        expect(draftQuickAudit?.action).toBe('conflict-decision');

        // R256, R257 & R972: saveEnquiryRecord stores a redacted restricted hit in conflictSnapshot with a per-run opaque 32-hex recordId
        expect(blockedEnq.conflictSnapshot).toBeDefined();
        const redactedSnapshotHit = blockedEnq.conflictSnapshot!.conflicts.find(
          (h) => h.name === 'Restricted matter',
        );
        expect(redactedSnapshotHit).toBeDefined();
        expect(redactedSnapshotHit!.recordId).toMatch(/^restricted-[0-9a-f]{32}$/);
        const legacySha256Prefix = crypto
          .createHash('sha256')
          .update(`not-a-law-firm:${restrictedMatter.id}`)
          .digest('hex')
          .slice(0, 16);
        expect(redactedSnapshotHit!.recordId).not.toBe(`restricted-${legacySha256Prefix}`);
        const searchTenantA = runEnquiryConflictSearch(
          { callingOnBehalfOf: 'Vanguard Secret Counterparty Ltd' },
          allPeople,
          allOrgs,
          allMatters,
          store.values,
          [],
          null,
          allLinks,
          () => false,
          'not-a-law-firm',
        );
        const searchTenantB = runEnquiryConflictSearch(
          { callingOnBehalfOf: 'Vanguard Secret Counterparty Ltd' },
          allPeople,
          allOrgs,
          allMatters,
          store.values,
          [],
          null,
          allLinks,
          () => false,
          'pembroke-vaughan',
        );
        expect(searchTenantA.allConflicts[0]?.recordId).toMatch(/^restricted-[0-9a-f]{32}$/);
        expect(searchTenantB.allConflicts[0]?.recordId).toMatch(/^restricted-[0-9a-f]{32}$/);
        expect(searchTenantA.allConflicts[0]?.recordId).not.toBe(
          searchTenantB.allConflicts[0]?.recordId,
        );
        expect(searchTenantA.allConflicts[0]?.recordId).not.toBe(`restricted-${legacySha256Prefix}`);
        // R972: each conflict search call produces a distinct opaque per-run token
        const prelimTenantA = detectPreliminaryConflicts(
          { callingOnBehalfOf: 'Vanguard Secret Counterparty Ltd' },
          allPeople,
          allOrgs,
          allMatters,
          store.values,
          [],
          null,
          allLinks,
          () => false,
          'not-a-law-firm',
        );
        expect(prelimTenantA[0]?.recordId).toMatch(/^restricted-[0-9a-f]{32}$/);
        expect(prelimTenantA[0]?.recordId).not.toBe(searchTenantA.allConflicts[0]?.recordId);
        expect(redactedSnapshotHit!.recordId).not.toContain(restrictedMatter.id);
        expect(JSON.stringify(blockedEnq.conflictSnapshot)).not.toContain(restrictedMatter.id);
        expect(JSON.stringify(blockedEnq.conflictSnapshot)).not.toContain(
          restrictedMatter.matterNumber,
        );
        expect(JSON.stringify(blockedEnq.conflictSnapshot)).not.toContain(
          'Ultra Secret Restricted Acquisition',
        );

        // Fee earner P-000002 cannot view restrictedMatter
        const convDenied = await runAsTestActor('P-000002', () =>
          prepareEnquiryConversion(blockedEnq.id, {}, 'P-000002'),
        );
        expect(convDenied.ok).toBe(false);
        expect(convDenied.conflictBlocked).toBe(true);
        const combinedReasons = (convDenied.conflictReasons ?? []).join(' | ');
        expect(combinedReasons).toContain('a restricted matter');
        expect(combinedReasons).not.toContain(restrictedMatter.matterNumber);
        expect(combinedReasons).not.toContain('Ultra Secret Restricted Acquisition');
      } finally {
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });
  });
});
