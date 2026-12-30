import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  loadAndValidateTenantConfig,
  TenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantMigrationRunner,
  TenantSearchRepository,
} from '@platform/core';
import notALawFirmBaseConfig from '../../client-not-a-law-firm/config/base.json';
import type { Matter } from '../../src/domain/types';
import { createDefaultEmploymentRecord } from '../../src/domain/employment';
import { resolveMatterIntakeComplianceRows } from '../../src/components/MatterProfileClient';
import { buildDefaultOrgStructure } from '../../src/domain/orgStructure';
import { runWithActiveActorSession } from '../../src/server/rbacRuntime';
import {
  getCatalogueRepository,
  getPlatformExtensionHost,
  getPmsRepository,
  resolveCurrentTenantContext,
  setActiveTenantConfigForTesting,
} from '../../src/platform/tenantRuntime';
import {
  createSignedEntraSessionCookie,
  createVerifiedSessionActorFromEntraSession,
  setTestEntraSessionOverride,
  verifySignedEntraSessionCookie,
} from '../../src/server/entraAuth';
import {
  assignEnquiryRecord,
  closeEnquiryRecord,
  completeClientCddRecord,
  createOrProposeKeyDateRecord,
  createRecordFromPms,
  deleteMatterRateOverrideRecord,
  dismissDuplicateMatch,
  executeKeyDateRemindersForTenant,
  executeMerge,
  getEmployeeDetailsForUser,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getKeyDatesConfig,
  getMatterPmsViewBundle,
  getMatterRepository,
  getPartyRepository,
  getRateOverrideRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
  listAuditEntriesForRecord,
  recordCddChecklistItemRecord,
  recordEngagementLetterSignedRecord,
  requestMatterBill,
  resetAllDemoData,
  saveEnquiryRecord,
  saveKeyDatesConfigRecord,
  saveMatterRateOverrideRecord,
  saveMatterRecord,
  saveOrganisationRecord,
  savePersonRecord,
  saveTaskRecord,
  signOffMatterCostsRecord,
  startOrLoadClientCddRecord,
  updateMatterConflictRecord,
  updateMatterLifecycleStatusRecord,
  uploadEvidenceArtifactRecord,
} from '../../src/server/services';
import { loadHomePageData, loadPeopleListPageData, loadShellContext } from '../../src/server/pageLoaders';
import { getMatterFinanceRows } from '../../src/server/financeServices';
import { revealEmployeePayrollAction } from '../../src/app/actions';
import { isActionDenied } from '../../src/domain/actionResult';
import { createSeedStore } from '../../src/seed/seedStoreBuilder';
import { loadCommittedSeedStore } from '../../src/seed/seedSnapshot';
import { testDataResetContext } from '../../src/test/testTenantContexts';
import {
  auditEntriesSince,
  getKeyDateRepository,
  markAuditPosition,
  runAsTestActor,
  setTestActorSession,
  testTenantCtx,
} from '../../src/server/testSupport/auditTestSupport';

describe('Platform Architecture Standard — Two-Tenant Isolation & Contract Tests', () => {
  it('R508 & R513 two-tenant isolation: savePersonRecord, getEmployeeDetailsForUser, and revealEmployeePayrollAction reject forged claims and block cross-tenant payroll reads/leaks with tampered Tenant B employee IDs', async () => {
    const rawBase = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../client-not-a-law-firm/config/base.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-ALPHA-ADMIN',
        tenantId: 'tenant-a',
        name: 'Alpha Admin',
        email: 'admin@tenant-a.example',
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r508-r513-a',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-BRAVO-ADMIN',
        tenantId: 'tenant-b',
        name: 'Bravo Admin',
        email: 'admin@tenant-b.example',
        roles: ['admin', 'managing_partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r508-r513-b',
    });

    const partyRepo = getPartyRepository();
    const hrRepo = getHrAndRbacRepository();
    const auditRepo = new TenantAuditRepository();
    const suffix = crypto.randomUUID().slice(0, 8);
    const alphaAdminId = `P-A-ADM-${suffix}`;
    const bravoEmpId = `P-B-EMP-${suffix}`;
    const bravoPayRef = `PAY-BRAVO-SECRET-${suffix}`;

    const baseEmpRecord = createDefaultEmploymentRecord({
      person: {
        id: alphaAdminId,
        firstName: 'Alpha',
        surname: 'Admin',
        jobTitle: 'Payroll Admin',
      },
      allPeople: [],
      orgStructure: buildDefaultOrgStructure({ legalName: 'Isolation Test Firm' }),
      byId: alphaAdminId,
      nowIso: '2026-11-19T12:00:00.000Z',
      status: 'Active',
      primaryDomain: 'tenant-a.example',
    });

    const alphaAdminPerson = {
      id: alphaAdminId,
      recordType: 'person' as const,
      recordOwnerId: alphaAdminId,
      recordStatusId: 'person_record_status.active',
      createdById: alphaAdminId,
      createdAt: '2026-11-19T12:00:00.000Z',
      updatedById: alphaAdminId,
      updatedAt: '2026-11-19T12:00:00.000Z',
      sourceId: null,
      lastVerifiedAt: '2026-11-19',
      tags: [],
      duplicateStatusId: 'duplicate_status.none',
      notDuplicateOf: [],
      possibleMatchIds: [],
      mergedIntoId: null,
      lastInteractionAt: '2026-11-19',
      customFields: {},
      titleId: null,
      firstName: 'Alpha',
      middleNames: '',
      surname: 'Admin',
      preferredName: '',
      dateOfBirth: '1985-01-01',
      otherNames: [],
      jobTitle: 'Payroll Admin',
      emails: [
        {
          id: `em-${alphaAdminId}`,
          address: `alpha.${suffix}@tenant-a.example`,
          typeId: 'email_type.work',
          isPrimary: true,
          active: true,
        },
      ],
      phones: [],
      preferredContactMethodId: null,
      preferredLanguageId: null,
      addresses: [],
      website: '',
      relationshipOwnerId: null,
      relationshipStatusId: null,
      relationshipStandingId: null,
      relationshipRoleIds: ['person_role.internal_colleague'],
      originId: null,
      firstKnownAt: '2026-01-01',
      engagementLevelId: null,
      interests: '',
      relationshipNotes: '',
      marketingConsentId: null,
      consentRecord: '',
      verificationStatusId: null,
      verifiedAt: null,
      verificationMethodId: null,
      verificationReviewerId: null,
      riskReferences: '',
      isEmployee: true,
      employeeRoleId: 'employee_role.system_administrator',
      departmentId: 'DEPT-HR',
      appRole: 'admin' as const,
      roles: ['admin' as const],
      employment: {
        ...baseEmpRecord,
        personId: alphaAdminId,
        employeeNumber: `EMP-A-${suffix}`,
        payroll: {
          ...baseEmpRecord.payroll!,
          externalPayrollReference: `PAY-ALPHA-${suffix}`,
        },
      },
    };

    const bravoEmpPerson = {
      ...alphaAdminPerson,
      id: bravoEmpId,
      recordOwnerId: bravoEmpId,
      createdById: bravoEmpId,
      updatedById: bravoEmpId,
      firstName: 'Bravo',
      surname: 'SecretEmployee',
      emails: [
        {
          id: `em-${bravoEmpId}`,
          address: `bravo.${suffix}@tenant-b.example`,
          typeId: 'email_type.work',
          isPrimary: true,
          active: true,
        },
      ],
      employment: {
        ...baseEmpRecord,
        personId: bravoEmpId,
        employeeNumber: `EMP-B-${suffix}`,
        payroll: {
          ...baseEmpRecord.payroll!,
          externalPayrollReference: bravoPayRef,
        },
      },
    };

    await partyRepo.putPeople(ctxA, [alphaAdminPerson]);
    await partyRepo.putPeople(ctxB, [bravoEmpPerson]);

    const signSession = (tenantId: 'tenant-a' | 'tenant-b', personId: string) => {
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const verified = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId,
          tenantId,
          oid: `00000000-0000-4000-8000-${personId.replace(/[^a-f0-9]/gi, '0').padStart(12, '0').slice(-12)}`,
          tid: '11111111-2222-4333-8444-555555555555',
          sub: personId,
          email: `${personId.toLowerCase()}@${tenantId}.example`,
          displayName: personId,
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        }),
      )!;
      setTestEntraSessionOverride(verified);
      return {
        personId,
        tenantId,
        tokenRoles: ['admin'],
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verified,
      };
    };

    try {
      // Forged tenant claim rejection
      expect(() =>
        resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: false as unknown as true,
            sub: alphaAdminId,
            tenantId: 'tenant-b',
            email: 'forged@tenant-a.example',
            name: 'Forged Actor',
            roles: ['admin'],
            mfaVerified: true,
          },
          hostingMode: 'multi_tenant',
          environment: 'test',
          correlationId: 'corr-forged-r513',
        }),
      ).toThrow();

      const baseCfgA = {
        ...rawBase,
        tenantId: 'tenant-a',
        displayName: 'Isolation Tenant Alpha',
        hostingMode: 'multi_tenant',
      };
      const baseCfgB = {
        ...rawBase,
        tenantId: 'tenant-b',
        displayName: 'Isolation Tenant Bravo',
        hostingMode: 'multi_tenant',
      };
      const overlayA = { tenantId: 'tenant-a', environment: 'test' };
      const overlayB = { tenantId: 'tenant-b', environment: 'test' };

      // Run as Tenant Alpha Payroll Admin and verify tampered Tenant B ID yields no data/leaks
      setActiveTenantConfigForTesting(baseCfgA, overlayA);
      const alphaSession = signSession('tenant-a', alphaAdminId);

      await runWithActiveActorSession(alphaSession, async () => {
        const [shellA, peopleListA, homeA] = await Promise.all([
          loadShellContext(alphaAdminId),
          loadPeopleListPageData(alphaAdminId, { pageSize: 200 }),
          loadHomePageData(alphaAdminId),
        ]);
        // R538: production loaders never include payroll on currentUser, effectiveWorkPerson, employees, people, or Home people
        expect(shellA.currentUser.employment?.payroll).toBeUndefined();
        expect(shellA.effectiveWorkPerson.employment?.payroll).toBeUndefined();
        for (const e of shellA.employees) {
          expect(e.employment?.payroll).toBeUndefined();
          expect(e.id).not.toBe(bravoEmpId);
        }
        for (const p of [...peopleListA.people, ...homeA.people]) {
          expect(p.employment?.payroll).toBeUndefined();
          expect(p.id).not.toBe(bravoEmpId);
        }

        const tamperedSave = await savePersonRecord(
          { firstName: 'Bravo', surname: '' },
          { id: bravoEmpId, byId: alphaAdminId, worksAtFirm: true },
        );
        expect(tamperedSave.person).toBeNull();

        const tamperedDetails = await getEmployeeDetailsForUser(
          bravoEmpId,
          alphaAdminId,
          { logViewPayroll: true, logViewSensitive: true },
        );
        expect(tamperedDetails.employment).toBeNull();
        expect(tamperedDetails.errors?.notFound).toBeTruthy();

        const tamperedAction = await revealEmployeePayrollAction(bravoEmpId);
        expect(isActionDenied(tamperedAction)).toBe(false);
        if (!isActionDenied(tamperedAction)) {
          expect(tamperedAction.ok).toBe(false);
          expect(tamperedAction.payroll).toBeNull();
        }
      });

      const bravoAuditsAfterTamper = await auditRepo.listAuditEntriesForRecord(
        ctxB,
        'employee_payroll',
        bravoEmpId,
      );
      expect(bravoAuditsAfterTamper.some((a) => a.byId === alphaAdminId)).toBe(false);

      // Positive control in Tenant Bravo
      setActiveTenantConfigForTesting(baseCfgB, overlayB);
      const bravoSession = signSession('tenant-b', bravoEmpId);
      await runWithActiveActorSession(bravoSession, async () => {
        const bravoMasked = await revealEmployeePayrollAction(bravoEmpId);
        expect(isActionDenied(bravoMasked)).toBe(false);
        if (!isActionDenied(bravoMasked)) {
          expect(bravoMasked.ok).toBe(true);
          expect(bravoMasked.payroll?.externalPayrollReference).toBe(bravoPayRef);
          if (bravoEmpPerson.employment?.payroll?.nationalInsuranceNumber) {
            expect(bravoMasked.payroll?.nationalInsuranceNumber.startsWith('•')).toBe(true);
          }
          expect(bravoMasked.payroll?.bankAccountName).toBe('');
        }
        const bravoAction = await revealEmployeePayrollAction(bravoEmpId, { mode: 'full' });
        expect(isActionDenied(bravoAction)).toBe(false);
        if (!isActionDenied(bravoAction)) {
          expect(bravoAction.ok).toBe(true);
          expect(bravoAction.payroll?.externalPayrollReference).toBe(bravoPayRef);
          expect(bravoAction.payroll?.nationalInsuranceNumber).toBe(
            bravoEmpPerson.employment?.payroll?.nationalInsuranceNumber,
          );
        }
      });
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await hrRepo.clearTenantData(ctxA).catch(() => undefined);
      await hrRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);
    }
  });

  it('R509 & R528 two-tenant isolation: allow-list-only restricted matters hide rows across all 5 PostgreSQL repositories, and restricted task assignment denies tampered cross-tenant IDs', async () => {
    const rawBase = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../client-not-a-law-firm/config/base.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-ALPHA-1',
        tenantId: 'tenant-alpha',
        name: 'Alpha User',
        email: 'alpha1@tenant-alpha.example',
        roles: ['partner', 'fee_earner', 'admin'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r528-r509-a',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-BRAVO-1',
        tenantId: 'tenant-bravo',
        name: 'Bravo User',
        email: 'bravo1@tenant-bravo.example',
        roles: ['partner', 'fee_earner', 'admin'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r528-r509-b',
    });

    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const intakeRepo = getIntakeQuoteRepository();
    const taskRepo = getTaskWorkflowRepository();
    const kdRepo = getKeyDateRepository();
    const regRepo = getRegisterRepository();
    const suffix = crypto.randomUUID().slice(0, 8);
    const allowListMatterId = `M-R528-AL-${suffix}`;
    const bravoMatterId = `M-BRAVO-AL-${suffix}`;
    const enqId = `ENQ-R528-${suffix}`;
    const quoteId = `QT-R528-${suffix}`;
    const taskId = `TSK-R528-${suffix}`;
    const signOffId = `SO-R528-${suffix}`;
    const kdId = `KD-R528-${suffix}`;
    const regId = `REG-R528-${suffix}`;

    const makePerson = (id: string) => ({
      id,
      recordType: 'person' as const,
      recordOwnerId: id,
      recordStatusId: 'person_record_status.active',
      createdById: id,
      createdAt: '2026-11-19T10:00:00.000Z',
      updatedById: id,
      updatedAt: '2026-11-19T10:00:00.000Z',
      sourceId: null,
      lastVerifiedAt: '2026-11-19',
      tags: [],
      duplicateStatusId: 'duplicate_status.none',
      notDuplicateOf: [],
      possibleMatchIds: [],
      mergedIntoId: null,
      lastInteractionAt: '2026-11-19',
      customFields: {},
      titleId: null,
      firstName: id,
      middleNames: '',
      surname: 'Tester',
      preferredName: '',
      dateOfBirth: '1988-01-01',
      otherNames: [],
      jobTitle: 'Solicitor',
      emails: [],
      phones: [],
      preferredContactMethodId: null,
      preferredLanguageId: null,
      addresses: [],
      website: '',
      relationshipOwnerId: null,
      relationshipStatusId: null,
      relationshipStandingId: null,
      relationshipRoleIds: ['person_role.internal_colleague'],
      originId: null,
      firstKnownAt: '2026-01-01',
      engagementLevelId: null,
      interests: '',
      relationshipNotes: '',
      marketingConsentId: null,
      consentRecord: '',
      verificationStatusId: null,
      verifiedAt: null,
      verificationMethodId: null,
      verificationReviewerId: null,
      riskReferences: '',
      isEmployee: true,
      employeeRoleId: 'employee_role.solicitor',
      departmentId: 'DEPT-RE',
      appRole: 'fee_earner' as const,
      roles: ['fee_earner' as const],
    });

    const seed = loadCommittedSeedStore();
    try {
      // Ensure pre-existing test runs (such as s021) do not leave stale rows in tenant-alpha/tenant-bravo.
      await regRepo.clearTenantData(ctxA).catch(() => undefined);
      await kdRepo.clearTenantData(ctxA).catch(() => undefined);
      await taskRepo.clearTenantData(ctxA).catch(() => undefined);
      await taskRepo.clearTenantData(ctxB).catch(() => undefined);
      await intakeRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxB).catch(() => undefined);

      await partyRepo.putPeople(ctxA, [
        makePerson('P-ALPHA-1'),
        makePerson('P-ALPHA-2'),
      ]);
      await partyRepo.putPeople(ctxB, [makePerson('P-BRAVO-1')]);

      // Seed allow-list-only restricted matter (isStaffMatter: false, hasEthicalWall: false, restrictedAccessUserIds: ['P-ALPHA-1'])
      await matterRepo.putMatter(
        ctxA,
        {
          ...structuredClone(seed.matters[0]!),
          id: allowListMatterId,
          matterNumber: `MAT-AL-${suffix}`,
          title: 'Allow-List Only Restricted Matter',
          clientId: 'P-ALPHA-1',
          responsiblePartnerId: 'P-ALPHA-1',
          supervisingPartnerId: 'P-ALPHA-1',
          leadFeeEarnerId: 'P-ALPHA-1',
          teamMemberIds: ['P-ALPHA-1'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: ['P-ALPHA-1'],
          createdById: 'P-ALPHA-1',
          updatedById: 'P-ALPHA-1',
        },
        {
          expectedRowVersion: null,
          sqlRestrictedAccessUserIds: ['P-ALPHA-1'],
        },
      );

      await matterRepo.putMatter(
        ctxB,
        {
          ...structuredClone(seed.matters[0]!),
          id: bravoMatterId,
          matterNumber: `MAT-BRV-${suffix}`,
          title: 'Bravo Allow-List Only Matter',
          clientId: 'P-BRAVO-1',
          responsiblePartnerId: 'P-BRAVO-1',
          supervisingPartnerId: 'P-BRAVO-1',
          leadFeeEarnerId: 'P-BRAVO-1',
          teamMemberIds: ['P-BRAVO-1'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: ['P-BRAVO-1'],
          createdById: 'P-BRAVO-1',
          updatedById: 'P-BRAVO-1',
        },
        {
          expectedRowVersion: null,
          sqlRestrictedAccessUserIds: ['P-BRAVO-1'],
        },
      );

      await intakeRepo.putEnquiry(ctxA, {
        ...structuredClone(seed.enquiries[0]!),
        id: enqId,
        reference: enqId,
        takenById: 'P-ALPHA-1',
        assignedToId: 'P-ALPHA-1',
        status: 'Converted',
        convertedMatterId: allowListMatterId,
        createdById: 'P-ALPHA-1',
        updatedById: 'P-ALPHA-1',
      });

      await intakeRepo.putQuote(ctxA, {
        ...structuredClone(seed.quotes[0]!),
        id: quoteId,
        reference: quoteId,
        linkedEnquiryId: enqId,
        status: 'Converted',
        convertedMatterId: allowListMatterId,
        createdById: 'P-ALPHA-1',
        updatedById: 'P-ALPHA-1',
      });

      await taskRepo.putTask(ctxA, {
        ...structuredClone(seed.tasks[0]!),
        id: taskId,
        reference: taskId,
        title: 'Allow-list Restricted Task',
        assignedTeamId: null,
        assignedPersonId: 'P-ALPHA-1',
        assignedPersonIds: ['P-ALPHA-1'],
        linkedRecords: [{ recordType: 'matter', recordId: allowListMatterId }],
        createdById: 'P-ALPHA-1',
        updatedById: 'P-ALPHA-1',
      });

      await taskRepo.putSignOff(ctxA, {
        id: signOffId,
        kind: 'write_off',
        title: 'Allow-list Sign-off',
        matterNumber: `MAT-AL-${suffix}`,
        matterId: allowListMatterId,
        subtitle: 'Allow-list Sign-off',
        requestedById: 'P-ALPHA-1',
        requestedAt: '2026-11-19T10:00:00.000Z',
        assignedPartnerId: 'P-ALPHA-1',
        status: 'Pending',
      });

      await kdRepo.putKeyDate(
        ctxA,
        {
          id: kdId,
          matterId: allowListMatterId,
          keyDateTypeId: 'limitation',
          category: 'limitation',
          title: 'Allow-list Key Date',
          dueDate: '2027-02-01',
          isCritical: true,
          status: 'confirmed',
          source: 'manual',
          teamId: 'TM-000001',
          responsiblePersonIds: ['P-ALPHA-1'],
          verification: { required: false },
          createdById: 'P-ALPHA-1',
          createdAt: '2026-11-19T10:00:00.000Z',
          updatedById: 'P-ALPHA-1',
          updatedAt: '2026-11-19T10:00:00.000Z',
          version: 1,
        },
        { expectedVersion: null },
      );

      await regRepo.createRegisterRecord(
        ctxA,
        {
          id: regId,
          registerTypeKey: 'complaint',
          reference: regId,
          title: 'Allow-list Complaint Register',
          status: 'open',
          matterId: allowListMatterId,
          enquiryId: null,
          personId: null,
          organisationId: null,
          ownerId: 'P-ALPHA-1',
          assignedApproverId: null,
          dueAt: null,
          reviewAt: null,
          reminderScheduleDays: [],
          fieldValues: {},
          createdById: 'P-ALPHA-1',
        },
        { recordInitialTransition: false },
      );

      // Unlisted P-ALPHA-2 sees ZERO rows across all 5 repositories!
      expect((await matterRepo.listVisibleMatters(ctxA, 'P-ALPHA-2')).some((m) => m.id === allowListMatterId)).toBe(false);
      expect(await matterRepo.getMatterById(ctxA, allowListMatterId, { viewerId: 'P-ALPHA-2' })).toBeNull();
      expect((await intakeRepo.listVisibleEnquiries(ctxA, 'P-ALPHA-2')).some((e) => e.id === enqId)).toBe(false);
      expect((await intakeRepo.listVisibleQuotes(ctxA, 'P-ALPHA-2')).some((q) => q.id === quoteId)).toBe(false);
      expect((await taskRepo.listVisibleTasks(ctxA, 'P-ALPHA-2')).some((t) => t.id === taskId)).toBe(false);
      expect((await taskRepo.listVisibleSignOffs(ctxA, 'P-ALPHA-2')).some((s) => s.id === signOffId)).toBe(false);
      expect((await kdRepo.listAllVisibleKeyDates(ctxA, 'P-ALPHA-2')).some((k) => k.id === kdId)).toBe(false);
      expect(await kdRepo.getKeyDateById(ctxA, kdId, 'P-ALPHA-2')).toBeNull();
      expect(await kdRepo.isMatterVisibleToViewer(ctxA, allowListMatterId, 'P-ALPHA-2')).toBe(false);
      expect((await regRepo.listVisibleRegisterRecords(ctxA, 'P-ALPHA-2')).some((r) => r.id === regId)).toBe(false);

      // Listed P-ALPHA-1 (positive control) sees ALL rows!
      expect((await matterRepo.listVisibleMatters(ctxA, 'P-ALPHA-1')).some((m) => m.id === allowListMatterId)).toBe(true);
      expect((await intakeRepo.listVisibleEnquiries(ctxA, 'P-ALPHA-1')).some((e) => e.id === enqId)).toBe(true);
      expect((await intakeRepo.listVisibleQuotes(ctxA, 'P-ALPHA-1')).some((q) => q.id === quoteId)).toBe(true);
      expect((await taskRepo.listVisibleTasks(ctxA, 'P-ALPHA-1')).some((t) => t.id === taskId)).toBe(true);
      expect((await taskRepo.listVisibleSignOffs(ctxA, 'P-ALPHA-1')).some((s) => s.id === signOffId)).toBe(true);
      expect((await kdRepo.listAllVisibleKeyDates(ctxA, 'P-ALPHA-1')).some((k) => k.id === kdId)).toBe(true);
      expect((await regRepo.listVisibleRegisterRecords(ctxA, 'P-ALPHA-1')).some((r) => r.id === regId)).toBe(true);

      // Tampered Tenant Bravo matter ID from Tenant Alpha saveTaskRecord session is rejected
      setActiveTenantConfigForTesting(
        { ...rawBase, tenantId: 'tenant-alpha', hostingMode: 'multi_tenant' },
        { tenantId: 'tenant-alpha', environment: 'test' },
      );
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const verifiedA = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-ALPHA-1',
          tenantId: 'tenant-alpha',
          oid: '00000000-0000-4000-8000-00000000a001',
          tid: '11111111-2222-4333-8444-555555555555',
          sub: 'P-ALPHA-1',
          email: 'alpha1@tenant-alpha.example',
          displayName: 'Alpha User',
          entraRoles: ['partner', 'fee_earner'],
          mappedRoles: ['partner', 'fee_earner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        }),
      )!;
      setTestEntraSessionOverride(verifiedA);
      await runWithActiveActorSession(
        {
          personId: 'P-ALPHA-1',
          tenantId: 'tenant-alpha',
          tokenRoles: ['partner', 'fee_earner'],
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: verifiedA,
        },
        async () => {
          const crossTenantTask = await saveTaskRecord(
            {
              title: 'Cross-Tenant Tamper Task',
              dueAt: '2027-02-01',
              assignedPersonId: 'P-ALPHA-1',
              linkedRecords: [{ recordType: 'matter', recordId: bravoMatterId }],
            },
            'P-ALPHA-1',
          );
          expect(isActionDenied(crossTenantTask)).toBe(true);
          expect(crossTenantTask.code).toBe('FORBIDDEN');
        },
      );
      expect((await taskRepo.listVisibleTasks(ctxB, 'P-BRAVO-1')).length).toBe(0);

      // R535 two-tenant isolation: admin tokenRoles (matter:restricted:access) in Tenant Alpha must NEVER leak onto other responsible persons or manual reminder recipients, nor touch Tenant Bravo
      await partyRepo.putPerson(ctxA, {
        ...makePerson('P-ALPHA-ADM'),
        roles: ['admin', 'managing_partner'],
        appRole: 'admin',
        isEmployee: true,
      });
      await getHrAndRbacRepository().putTeam(ctxA, {
        id: 'TM-000001',
        name: 'Alpha Property',
        description: 'Alpha test team',
        leadIds: ['P-ALPHA-ADM'],
        memberIds: ['P-ALPHA-1', 'P-ALPHA-2', 'P-ALPHA-ADM'],
        practiceAreaIds: [],
        active: true,
        createdById: 'P-ALPHA-ADM',
        createdAt: '2026-11-19T10:00:00.000Z',
        updatedById: 'P-ALPHA-ADM',
        updatedAt: '2026-11-19T10:00:00.000Z',
      });
      const existingAlphaWallMatter = (await matterRepo.getMatterById(
        ctxA,
        allowListMatterId,
        { includeRestricted: true },
      ))!;
      await matterRepo.putMatter(
        ctxA,
        {
          ...existingAlphaWallMatter,
          teamMemberIds: ['P-ALPHA-1', 'P-ALPHA-ADM'],
          restrictedAccessUserIds: ['P-ALPHA-1', 'P-ALPHA-ADM'],
        },
        {
          expectedRowVersion: null,
          sqlRestrictedAccessUserIds: ['P-ALPHA-1', 'P-ALPHA-ADM'],
        },
      );
      const adminVerifiedA = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-ALPHA-ADM',
          tenantId: 'tenant-alpha',
          oid: '00000000-0000-4000-8000-00000000a099',
          tid: '11111111-2222-4333-8444-555555555555',
          sub: 'P-ALPHA-ADM',
          email: 'alpha-adm@tenant-alpha.example',
          displayName: 'Alpha Admin',
          entraRoles: ['admin', 'managing_partner'],
          mappedRoles: ['admin', 'managing_partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        }),
      )!;
      setTestEntraSessionOverride(adminVerifiedA);
      const adminTokenCtxA = resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub: 'P-ALPHA-ADM',
          tenantId: 'tenant-alpha',
          name: 'Alpha Admin',
          email: 'alpha-adm@tenant-alpha.example',
          roles: ['admin', 'managing_partner'],
          mfaVerified: true,
        },
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 'corr-r535-alpha-adm',
      });
      await runWithActiveActorSession(
        {
          personId: 'P-ALPHA-ADM',
          tenantId: 'tenant-alpha',
          tokenRoles: ['admin', 'managing_partner'],
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: adminVerifiedA,
        },
        async () => {
          const r535CreateDenied = await createOrProposeKeyDateRecord(
            {
              matterId: allowListMatterId,
              keyDateTypeId: 'limitation',
              title: 'R535 Alpha Blocked Responsible',
              dueDate: '2027-02-15',
              intent: 'propose',
              teamId: 'TM-000001',
              responsiblePersonIds: ['P-ALPHA-2'],
            },
            'P-ALPHA-ADM',
          );
          expect(r535CreateDenied.ok).toBe(false);
          expect(r535CreateDenied.error).toMatch(/does not have access to restricted matter/i);
        },
      );

      // Update allow-list key date to list unpermitted P-ALPHA-2 + permitted P-ALPHA-1 and run manual reminder as admin tokenRoles in Tenant Alpha
      await kdRepo.putKeyDate(
        ctxA,
        {
          id: kdId,
          matterId: allowListMatterId,
          keyDateTypeId: 'limitation',
          category: 'limitation',
          title: 'Allow-list Key Date',
          dueDate: '2027-02-01',
          isCritical: true,
          status: 'confirmed',
          source: 'manual',
          teamId: 'TM-000001',
          responsiblePersonIds: ['P-ALPHA-2', 'P-ALPHA-1'],
          verification: { required: false },
          createdById: 'P-ALPHA-1',
          createdAt: '2026-11-19T10:00:00.000Z',
          updatedById: 'P-ALPHA-1',
          updatedAt: '2026-11-19T10:00:00.000Z',
          version: 2,
        },
        { expectedVersion: 1 },
      );
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2027-02-01T10:00:00.000Z'));
      try {
        await executeKeyDateRemindersForTenant(adminTokenCtxA, {
          triggerSource: 'manual',
          triggeredById: 'P-ALPHA-ADM',
        });
      } finally {
        vi.useRealTimers();
      }
      const alphaTasksAfterR535 = await taskRepo.listAllTasksUnfiltered<{ assignedPersonId?: string | null; assignedPersonIds?: string[] }>(ctxA);
      expect(alphaTasksAfterR535.some((t) => t.assignedPersonId === 'P-ALPHA-2' || (t.assignedPersonIds ?? []).includes('P-ALPHA-2'))).toBe(false);
      expect(alphaTasksAfterR535.some((t) => t.assignedPersonId === 'P-ALPHA-1')).toBe(true);
      expect((await taskRepo.listAllNotificationsUnfiltered<{ recipientId: string }>(ctxA)).some((n) => n.recipientId === 'P-ALPHA-2')).toBe(false);
      expect((await taskRepo.listVisibleTasks(ctxB, 'P-BRAVO-1')).length).toBe(0);

      // R568 two-tenant isolation: a task linked to TWO key dates where the second key_date belongs to allowListMatterId
      // must be hidden from unpermitted P-ALPHA-2 in SQL task visibility and global search while visible to P-ALPHA-1 and leaving Bravo isolated
      await matterRepo.putMatter(
        ctxA,
        {
          ...structuredClone(seed.matters[0]!),
          id: `MAT-R568-OPEN-${suffix}`,
          matterNumber: `MAT-R568-OPEN-${suffix}`,
          title: 'Alpha Unrestricted Matter R568',
          clientId: 'P-ALPHA-1',
          responsiblePartnerId: 'P-ALPHA-1',
          supervisingPartnerId: 'P-ALPHA-1',
          leadFeeEarnerId: 'P-ALPHA-1',
          teamMemberIds: ['P-ALPHA-1', 'P-ALPHA-2'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
          createdById: 'P-ALPHA-1',
          updatedById: 'P-ALPHA-1',
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await kdRepo.putKeyDate(
        ctxA,
        {
          id: `KD-R568-OPEN-${suffix}`,
          matterId: `MAT-R568-OPEN-${suffix}`,
          keyDateTypeId: 'limitation',
          category: 'limitation',
          title: 'R568 Alpha Open KeyDate',
          dueDate: '2027-02-01',
          isCritical: false,
          status: 'confirmed',
          source: 'manual',
          teamId: 'TM-000001',
          responsiblePersonIds: ['P-ALPHA-1'],
          verification: { required: false },
          createdById: 'P-ALPHA-1',
          createdAt: '2026-11-19T10:00:00.000Z',
          updatedById: 'P-ALPHA-1',
          updatedAt: '2026-11-19T10:00:00.000Z',
          version: 1,
        },
        { expectedVersion: null },
      );
      const r568TwoKdTaskId = `TSK-R568-ISO-${suffix}`;
      await taskRepo.putTask(ctxA, {
        ...structuredClone(seed.tasks[0]!),
        id: r568TwoKdTaskId,
        reference: r568TwoKdTaskId,
        title: `DualKdSecretR568 ${suffix}`,
        assignedTeamId: null,
        assignedPersonId: 'P-ALPHA-1',
        assignedPersonIds: ['P-ALPHA-1'],
        linkedKeyDateId: `KD-R568-OPEN-${suffix}`,
        linkedRecords: [
          { recordType: 'key_date', recordId: `KD-R568-OPEN-${suffix}` },
          { recordType: 'key_date', recordId: kdId },
        ] as unknown as Parameters<typeof taskRepo.putTask>[1]['linkedRecords'],
        createdById: 'P-ALPHA-1',
        updatedById: 'P-ALPHA-1',
      });
      expect((await taskRepo.listVisibleTasks(ctxA, 'P-ALPHA-2')).some((t) => t.id === r568TwoKdTaskId)).toBe(false);
      expect((await taskRepo.listVisibleTasks(ctxA, 'P-ALPHA-1')).some((t) => t.id === r568TwoKdTaskId)).toBe(true);
      const searchRepo = new TenantSearchRepository();
      const alphaP2Search = await searchRepo.searchRecords(ctxA, {
        query: `DualKdSecretR568`,
        entityTypes: ['task'],
        actor: {
          actorId: 'P-ALPHA-2',
          hasRestrictedMatterAccess: false,
          canViewDocuments: true,
          canViewQuotes: true,
          canViewFinance: false,
          canViewKeyDates: true,
          permittedDiaryTeamIds: ['TM-000001'],
          canViewRegisters: true,
          canManageUndertakings: true,
        },
      });
      expect(alphaP2Search.hits.some((h) => h.id === r568TwoKdTaskId)).toBe(false);
      const alphaP1Search = await searchRepo.searchRecords(ctxA, {
        query: `DualKdSecretR568`,
        entityTypes: ['task'],
        actor: {
          actorId: 'P-ALPHA-1',
          hasRestrictedMatterAccess: false,
          canViewDocuments: true,
          canViewQuotes: true,
          canViewFinance: false,
          canViewKeyDates: true,
          permittedDiaryTeamIds: ['TM-000001'],
          canViewRegisters: true,
          canManageUndertakings: true,
        },
      });
      expect(alphaP1Search.hits.some((h) => h.id === r568TwoKdTaskId)).toBe(true);
      const bravoSearch = await searchRepo.searchRecords(ctxB, {
        query: `DualKdSecretR568`,
        entityTypes: ['task'],
        actor: {
          actorId: 'P-BRAVO-1',
          hasRestrictedMatterAccess: true,
          canViewDocuments: true,
          canViewQuotes: true,
          canViewFinance: false,
          canViewKeyDates: true,
          permittedDiaryTeamIds: ['TM-000001'],
          canViewRegisters: true,
          canManageUndertakings: true,
        },
      });
      expect(bravoSearch.hits).toHaveLength(0);
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await getHrAndRbacRepository().clearTenantData(ctxA).catch(() => undefined);
      await regRepo.clearTenantData(ctxA).catch(() => undefined);
      await kdRepo.clearTenantData(ctxA).catch(() => undefined);
      await taskRepo.clearTenantData(ctxA).catch(() => undefined);
      await taskRepo.clearTenantData(ctxB).catch(() => undefined);
      await intakeRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);
    }
  });

  it('R510 (B20): refuses opening a new matter without a conflictCheckRecord while preserving normal clearance, referred blocking, stored Not started/In progress submit_cleared, PMS import, and two-tenant isolation', async () => {
    const rawBase = JSON.parse(
      fs.readFileSync(
        path.join(process.cwd(), 'client-not-a-law-firm', 'config', 'base.json'),
        'utf8',
      ),
    ) as import('../src/api').TenantConfiguration;
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-ALPHA-1',
        tenantId: 'tenant-alpha',
        name: 'Alpha Partner',
        email: 'alpha510@tenant-alpha.example',
        roles: ['partner', 'fee_earner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r510-alpha',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-BRAVO-1',
        tenantId: 'tenant-bravo',
        name: 'Bravo Partner',
        email: 'bravo510@tenant-bravo.example',
        roles: ['partner', 'fee_earner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r510-bravo',
    });
    const matterRepo = getMatterRepository();
    const partyRepo = getPartyRepository();
    const intakeRepo = getIntakeQuoteRepository();
    const hrRepo = getHrAndRbacRepository();
    const taskRepo = getTaskWorkflowRepository();

    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const store = loadCommittedSeedStore();
      const feeEarner = store.people.find((p) => p.id === 'P-000002')!;
      const adminUser = store.people.find((p) => p.id === 'P-000004')!;
      const clientOrg = store.organisations.find((o) => o.id === 'O-000001')!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();

      const makeSession = (
        person: typeof feeEarner,
        roles: string[],
        email: string,
      ) => {
        const cookie = createSignedEntraSessionCookie({
          personId: person.id,
          tenantId: 'not-a-law-firm',
          oid: person.entraObjectId ?? `00000000-0000-4000-8000-${person.id.replace(/\D/g, '').padStart(12, '0')}`,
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
          mfaVerified: true,
          expiresAtMs: Date.parse(expiresAt),
          verifiedSession: verifySignedEntraSessionCookie(cookie)!,
        };
      };

      const feSession = makeSession(feeEarner, ['fee_earner'], 'fe-r510@notalawfirm.example');
      const adminSession = makeSession(adminUser, ['admin'], 'admin-r510@notalawfirm.example');

      const baseNewInput = {
        title: 'R510 Invented Matter Without Conflict Check',
        clientId: clientOrg.id,
        practiceAreaId: 'work_type.real_estate_and_property',
        workTypeSubcategoryId: 'work_type.real_estate_and_property_commercial_property',
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: feeEarner.id,
        teamMemberIds: [feeEarner.id, 'P-000001'],
        agreedFeeCapGbp: 5000,
        feeEstimateGbp: 5000,
      };

      // (a) Bypass test: brand-new matter with saveMode: 'submit_cleared' and NO conflictCheckRecord must NOT open
      const bypassSubmitCleared = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          { ...baseNewInput },
          { byId: feeEarner.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(bypassSubmitCleared.matter).toBeNull();
      expect(bypassSubmitCleared.errors?.conflict).toBe(
        'Run and record a conflict check before opening this matter.',
      );

      // (a2) Plain save (saveMode omitted) requesting open status without conflictCheckRecord must also fail
      const bypassPlainOpen = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          { ...baseNewInput, matterStatusId: 'matter_status.active' },
          { byId: feeEarner.id },
        ),
      );
      expect(bypassPlainOpen.matter).toBeNull();
      expect(bypassPlainOpen.errors?.conflict).toBe(
        'Run and record a conflict check before opening this matter.',
      );

      // (b) Normal clearance with a recorded ConflictCheckRecord opens
      const clearedRecord = {
        status: 'Cleared' as const,
        outcomeLabel: 'Cleared by fee earner' as const,
        declarationConfirmed: true,
        reviewerMessage: 'Conflicts searched and cleared.',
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
      };
      const normalOpen = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          {
            ...baseNewInput,
            title: 'R510 Cleared Opening',
            conflictCheckRecord: clearedRecord,
          },
          { byId: feeEarner.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(normalOpen.errors).toBeUndefined();
      expect(normalOpen.matter).not.toBeNull();
      expect(normalOpen.matter?.matterStatusId).not.toBe('matter_status.prospective');
      expect(normalOpen.matter?.conflictCheckRecord?.status).toBe('Cleared');

      // (c) Referred conflict record blocks fee earner from opening
      const referredSave = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          {
            ...baseNewInput,
            title: 'R510 Referred Matter',
            conflictCheckRecord: {
              ...clearedRecord,
              status: 'Referred',
              outcomeLabel: 'Referred to risk for review',
            },
          },
          { byId: feeEarner.id, saveMode: 'submit_referred' },
        ),
      );
      expect(referredSave.errors).toBeUndefined();
      expect(referredSave.matter).not.toBeNull();
      const referredReopen = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          { ...baseNewInput, title: 'R510 Referred Matter' },
          { id: referredSave.matter!.id, byId: feeEarner.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(referredReopen.matter).toBeNull();
      expect(referredReopen.errors?.conflict).toContain('referred to Risk');

      // (d) Stored 'Not started' and 'In progress' conflictCheckRecord + submit_cleared still opens (owner decision)
      for (const initialStatus of ['Not started', 'In progress'] as const) {
        const draftRes = await runWithActiveActorSession(feSession, async () =>
          saveMatterRecord(
            {
              ...baseNewInput,
              title: `R510 Stored ${initialStatus} Draft`,
              conflictCheckRecord: {
                ...clearedRecord,
                status: initialStatus,
                outcomeLabel: 'Pending',
              },
            },
            { byId: feeEarner.id, saveMode: 'draft' },
          ),
        );
        expect(draftRes.errors).toBeUndefined();
        expect(draftRes.matter?.conflictCheckRecord?.status).toBe(initialStatus);

        const promotedOpen = await runWithActiveActorSession(feSession, async () =>
          saveMatterRecord(
            {
              ...baseNewInput,
              title: `R510 Stored ${initialStatus} Draft`,
            },
            { id: draftRes.matter!.id, byId: feeEarner.id, saveMode: 'submit_cleared' },
          ),
        );
        expect(promotedOpen.errors).toBeUndefined();
        expect(promotedOpen.matter).not.toBeNull();
        expect(promotedOpen.matter?.conflictCheckRecord?.status).toBe('Cleared');
      }

      // (e) PMS import path still opens without conflictCheckRecord and records 'Not started' (not 'Clear')
      const pmsBundle = await runWithActiveActorSession(adminSession, async () =>
        getMatterPmsViewBundle('M-000001', adminUser.id),
      );
      expect(isActionDenied(pmsBundle)).toBe(false);
      if (isActionDenied(pmsBundle) || pmsBundle.allUnlinkedPmsMatters.length === 0) {
        throw new Error('Expected at least one unlinked PMS matter in seed workbook.');
      }
      const unlinkedCode = pmsBundle.allUnlinkedPmsMatters[0]!.matter_code;
      const pmsImportRes = await runWithActiveActorSession(adminSession, async () =>
        createRecordFromPms('matter', unlinkedCode, adminUser.id, { mfaVerified: true }),
      );
      expect(pmsImportRes.ok).toBe(true);
      expect(pmsImportRes.createdId).toBeDefined();
      const importedMatter = await matterRepo.getMatterById<import('../../src/domain/types').Matter>(
        testTenantCtx(adminUser.id),
        pmsImportRes.createdId!,
        { includeRestricted: true },
      );
      expect(importedMatter).not.toBeNull();
      expect((importedMatter as { conflictCheckStatus?: string })?.conflictCheckStatus).not.toBe('Clear');
      expect((importedMatter as { isPmsImport?: boolean })?.isPmsImport).toBe(true);
      const pmsComplianceRows = resolveMatterIntakeComplianceRows(importedMatter!, {
        overallRisk: null,
        completedQuestions: 0,
        totalQuestions: 0,
      });
      expect(pmsComplianceRows.conflictCheck.label).toBe(
        'Imported from PMS: conflict check recorded in the source system',
      );

      // (f) Two-tenant variant: cross-tenant opts.id from Tenant Bravo cannot be opened or read in Tenant Alpha
      setActiveTenantConfigForTesting(
        { ...rawBase, tenantId: 'tenant-bravo', hostingMode: 'multi_tenant' },
        { tenantId: 'tenant-bravo', environment: 'test' },
      );
      await partyRepo.putPerson(ctxB, {
        ...feeEarner,
        id: 'P-BRAVO-1',
        firstName: 'Bravo',
        surname: 'Partner',
        roles: ['partner', 'fee_earner'],
        isEmployee: true,
        isLeaver: false,
      });
      await partyRepo.putOrganisation(ctxB, {
        ...clientOrg,
        id: 'O-BRAVO-1',
        legalName: 'Bravo Invented Holdings Ltd',
      });
      const bravoMatterSeed = store.matters.find((m) => m.id === 'M-000001')!;
      const bravoMatterId = 'M-BRAVO-R510';
      await matterRepo.putMatter(
        ctxB,
        {
          ...bravoMatterSeed,
          id: bravoMatterId,
          matterNumber: 'BRV510-0001',
          title: 'Bravo Prospective Matter',
          clientId: 'O-BRAVO-1',
          matterStatusId: 'matter_status.prospective',
          conflictCheckStatus: 'Not started',
          conflictCheckRecord: {
            ...clearedRecord,
            status: 'Not started',
            outcomeLabel: 'Pending',
          },
          responsiblePartnerId: 'P-BRAVO-1',
          supervisingPartnerId: 'P-BRAVO-1',
          leadFeeEarnerId: 'P-BRAVO-1',
          teamMemberIds: ['P-BRAVO-1'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );

      setActiveTenantConfigForTesting(
        { ...rawBase, tenantId: 'tenant-alpha', hostingMode: 'multi_tenant' },
        { tenantId: 'tenant-alpha', environment: 'test' },
      );
      await partyRepo.putPerson(ctxA, {
        ...feeEarner,
        id: 'P-ALPHA-1',
        firstName: 'Alpha',
        surname: 'Partner',
        roles: ['partner', 'fee_earner'],
        isEmployee: true,
        isLeaver: false,
      });
      await partyRepo.putOrganisation(ctxA, {
        ...clientOrg,
        id: 'O-ALPHA-1',
        legalName: 'Alpha Invented Holdings Ltd',
      });
      const alphaSession = {
        personId: 'P-ALPHA-1',
        tenantId: 'tenant-alpha',
        tokenRoles: ['partner', 'fee_earner'],
        mfaVerified: true,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(
          createSignedEntraSessionCookie({
            personId: 'P-ALPHA-1',
            tenantId: 'tenant-alpha',
            oid: '00000000-0000-4000-8000-00000000a510',
            tid: '11111111-2222-4333-8444-555555555555',
            sub: 'P-ALPHA-1',
            email: 'alpha510@tenant-alpha.example',
            displayName: 'Alpha Partner',
            entraRoles: ['partner', 'fee_earner'],
            mappedRoles: ['partner', 'fee_earner'],
            entraGroups: [],
            mfaVerified: true,
            amr: ['pwd', 'mfa'],
            authenticatedAt: nowIso,
            expiresAt,
          }),
        )!,
      };
      setTestEntraSessionOverride(alphaSession.verifiedSession);
      const crossTenantOpen = await runWithActiveActorSession(alphaSession, async () =>
        saveMatterRecord(
          {
            ...baseNewInput,
            clientId: 'O-ALPHA-1',
            responsiblePartnerId: 'P-ALPHA-1',
            supervisingPartnerId: 'P-ALPHA-1',
            leadFeeEarnerId: 'P-ALPHA-1',
            teamMemberIds: ['P-ALPHA-1'],
            conflictCheckRecord: clearedRecord,
          },
          { id: bravoMatterId, byId: 'P-ALPHA-1', saveMode: 'submit_cleared' },
        ),
      );
      expect(crossTenantOpen.matter).toBeNull();
      expect(crossTenantOpen.errors?.access).toBeDefined();
      const bravoAfter = await matterRepo.getMatterById<import('../../src/domain/types').Matter>(
        ctxB,
        bravoMatterId,
        { includeRestricted: true },
      );
      expect(bravoAfter?.matterStatusId).toBe('matter_status.prospective');
      expect(bravoAfter?.conflictCheckRecord?.status).toBe('Not started');
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await taskRepo.clearTenantData(ctxA).catch(() => undefined);
      await intakeRepo.clearTenantData(ctxA).catch(() => undefined);
      await hrRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R536: refuses submit_cleared after draft with no persisted conflictCheckRecord and for unopened legacy-only Clear matters, allows submit_referred and persisted In progress -> submit_cleared, and isolates across two tenants', async () => {
    const rawBase = JSON.parse(JSON.stringify(notALawFirmBaseConfig));
    setActiveTenantConfigForTesting(rawBase, {
      tenantId: 'not-a-law-firm',
      environment: 'test',
    });
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-ALPHA-1',
        tenantId: 'tenant-alpha',
        name: 'Alpha Partner',
        email: 'alpha@tenant-alpha.example',
        roles: ['partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r536-alpha',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-BRAVO-1',
        tenantId: 'tenant-bravo',
        name: 'Bravo Partner',
        email: 'bravo@tenant-bravo.example',
        roles: ['partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r536-bravo',
    });
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const hrRepo = getHrAndRbacRepository();
    const intakeRepo = getIntakeQuoteRepository();
    const taskRepo = getTaskWorkflowRepository();

    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const seed = loadCommittedSeedStore();
      const feeEarner = seed.people.find((p) => p.id === 'P-000002')!;
      const clientOrg = seed.organisations.find((o) => !o.mergedIntoId)!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const feSession = {
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['fee_earner'],
        mfaVerified: true,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(
          createSignedEntraSessionCookie({
            personId: feeEarner.id,
            tenantId: 'not-a-law-firm',
            oid: feeEarner.entraObjectId ?? '00000000-0000-4000-8000-000000000002',
            tid: '11111111-2222-3333-4444-000000000000',
            sub: feeEarner.id,
            email: 'fe-r536@notalawfirm.example',
            displayName: `${feeEarner.firstName} ${feeEarner.surname}`,
            entraRoles: ['fee_earner'],
            mappedRoles: ['fee_earner'],
            entraGroups: [],
            mfaVerified: true,
            amr: ['pwd', 'mfa'],
            authenticatedAt: nowIso,
            expiresAt,
          }),
        )!,
      };
      const baseNewInput = {
        title: 'R536 Draft Then Submit Cleared Bypass',
        clientId: clientOrg.id,
        practiceAreaId: 'work_type.real_estate_and_property',
        workTypeSubcategoryId: 'work_type.real_estate_and_property_commercial_property',
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: feeEarner.id,
        teamMemberIds: [feeEarner.id, 'P-000001'],
        agreedFeeCapGbp: 5000,
        feeEstimateGbp: 5000,
      };

      // 1. Draft with NO conflictCheckRecord, then save same ID with submit_cleared MUST be refused
      setTestEntraSessionOverride(feSession.verifiedSession);
      const draftNoRecord = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord({ ...baseNewInput }, { byId: feeEarner.id, saveMode: 'draft' }),
      );
      expect(draftNoRecord.matter).not.toBeNull();
      const draftId = draftNoRecord.matter!.id;
      const draftReFetched = await matterRepo.getMatterById<import('../../src/domain/types').Matter>(
        testTenantCtx(feeEarner.id),
        draftId,
        { includeRestricted: true },
      );
      expect(draftReFetched?.conflictCheckRecord).toBeUndefined();

      const bypassAfterDraft = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          { ...baseNewInput, title: 'R536 Bypass After Draft' },
          { id: draftId, byId: feeEarner.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(bypassAfterDraft.matter).toBeNull();
      expect(bypassAfterDraft.errors?.conflict).toBe(
        'Run and record a conflict check before opening this matter.',
      );

      // 2. Draft with no record -> submit_referred is allowed (stays Prospective / Referred)
      const referFromDraft = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          { ...baseNewInput, title: 'R536 Referred After Draft' },
          { id: draftId, byId: feeEarner.id, saveMode: 'submit_referred' },
        ),
      );
      expect(referFromDraft.matter).not.toBeNull();
      expect(referFromDraft.matter?.matterStatusId).toBe('matter_status.prospective_enquiry');
      expect(referFromDraft.matter?.conflictCheckRecord?.status).toBe('Referred');

      // 3. Persisted In progress record -> submit_cleared opens
      const inProgressDraft = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          {
            ...baseNewInput,
            title: 'R536 Persisted In Progress',
            conflictCheckRecord: {
              status: 'In progress',
              outcomeLabel: 'Pending',
              declarationConfirmed: false,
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
          { byId: feeEarner.id, saveMode: 'draft' },
        ),
      );
      expect(inProgressDraft.matter?.conflictCheckRecord?.status).toBe('In progress');
      const openPersisted = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          { ...baseNewInput, title: 'R536 Persisted In Progress' },
          { id: inProgressDraft.matter!.id, byId: feeEarner.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(openPersisted.matter).not.toBeNull();
      expect(openPersisted.matter?.conflictCheckRecord?.status).toBe('Cleared');
      expect(openPersisted.matter?.matterStatusId).not.toBe('matter_status.prospective_enquiry');
      expect(openPersisted.matter?.openedAt).toBeTruthy();

      // 4. Legacy-only Prospective matter (conflictCheckStatus: 'Clear', no persisted conflictCheckRecord, openedAt: null) -> refused on submit_cleared
      const legacyOnlyMatterId = 'M-R536-LEGACY-CLEAR';
      const templateMatter = seed.matters.find((m) => m.id === 'M-000001')!;
      await matterRepo.putMatter(
        testTenantCtx(feeEarner.id),
        {
          ...structuredClone(templateMatter),
          id: legacyOnlyMatterId,
          matterNumber: 'MAT-R536-LEG',
          title: 'R536 Legacy Clear Only Unopened',
          clientId: clientOrg.id,
          matterStatusId: 'matter_status.prospective',
          openedAt: null,
          conflictCheckStatus: 'Clear',
          conflictCheckRecord: undefined,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: feeEarner.id,
          teamMemberIds: [feeEarner.id, 'P-000001'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      const legacyOpenDenied = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          { ...baseNewInput, title: 'R536 Legacy Clear Only Unopened' },
          { id: legacyOnlyMatterId, byId: feeEarner.id, saveMode: 'submit_cleared' },
        ),
      );
      expect(legacyOpenDenied.matter).toBeNull();
      expect(legacyOpenDenied.errors?.conflict).toBe(
        'Run and record a conflict check before opening this matter.',
      );

      // 5. Two-tenant variant in Tenant Alpha vs Tenant Bravo
      setActiveTenantConfigForTesting(
        { ...rawBase, tenantId: 'tenant-bravo', hostingMode: 'multi_tenant' },
        { tenantId: 'tenant-bravo', environment: 'test' },
      );
      await partyRepo.putPerson(ctxB, { ...feeEarner, id: 'P-BRAVO-1', firstName: 'Bravo', surname: 'User' });
      await partyRepo.putOrganisation(ctxB, { ...clientOrg, id: 'O-BRAVO-1', legalName: 'Bravo Corp Ltd' });
      await matterRepo.putMatter(
        ctxB,
        {
          ...structuredClone(templateMatter),
          id: 'M-BRAVO-R536',
          matterNumber: 'BRV-536',
          title: 'Bravo Unopened Legacy Clear',
          clientId: 'O-BRAVO-1',
          matterStatusId: 'matter_status.prospective',
          openedAt: null,
          conflictCheckStatus: 'Clear',
          conflictCheckRecord: undefined,
          responsiblePartnerId: 'P-BRAVO-1',
          supervisingPartnerId: 'P-BRAVO-1',
          leadFeeEarnerId: 'P-BRAVO-1',
          teamMemberIds: ['P-BRAVO-1'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );

      setActiveTenantConfigForTesting(
        { ...rawBase, tenantId: 'tenant-alpha', hostingMode: 'multi_tenant' },
        { tenantId: 'tenant-alpha', environment: 'test' },
      );
      await partyRepo.putPerson(ctxA, {
        ...feeEarner,
        id: 'P-ALPHA-1',
        firstName: 'Alpha',
        surname: 'FeeEarner',
        roles: ['fee_earner'],
      });
      await partyRepo.putOrganisation(ctxA, { ...clientOrg, id: 'O-ALPHA-1', legalName: 'Alpha Corp Ltd' });
      const alphaSession = {
        personId: 'P-ALPHA-1',
        tenantId: 'tenant-alpha',
        tokenRoles: ['fee_earner'],
        mfaVerified: true,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(
          createSignedEntraSessionCookie({
            personId: 'P-ALPHA-1',
            tenantId: 'tenant-alpha',
            oid: '00000000-0000-4000-8000-00000000a536',
            tid: '11111111-2222-4333-8444-555555555555',
            sub: 'P-ALPHA-1',
            email: 'alpha536@tenant-alpha.example',
            displayName: 'Alpha FeeEarner',
            entraRoles: ['fee_earner'],
            mappedRoles: ['fee_earner'],
            entraGroups: [],
            mfaVerified: true,
            amr: ['pwd', 'mfa'],
            authenticatedAt: nowIso,
            expiresAt,
          }),
        )!,
      };
      setTestEntraSessionOverride(alphaSession.verifiedSession);
      const alphaDraft = await runWithActiveActorSession(alphaSession, async () =>
        saveMatterRecord(
          {
            ...baseNewInput,
            title: 'Alpha R536 Draft',
            clientId: 'O-ALPHA-1',
            responsiblePartnerId: 'P-ALPHA-1',
            supervisingPartnerId: 'P-ALPHA-1',
            leadFeeEarnerId: 'P-ALPHA-1',
            teamMemberIds: ['P-ALPHA-1'],
          },
          { byId: 'P-ALPHA-1', saveMode: 'draft' },
        ),
      );
      expect(alphaDraft.matter).not.toBeNull();
      const alphaSubmitDenied = await runWithActiveActorSession(alphaSession, async () =>
        saveMatterRecord(
          {
            ...baseNewInput,
            title: 'Alpha R536 Submit Cleared',
            clientId: 'O-ALPHA-1',
            responsiblePartnerId: 'P-ALPHA-1',
            supervisingPartnerId: 'P-ALPHA-1',
            leadFeeEarnerId: 'P-ALPHA-1',
            teamMemberIds: ['P-ALPHA-1'],
          },
          { id: alphaDraft.matter!.id, byId: 'P-ALPHA-1', saveMode: 'submit_cleared' },
        ),
      );
      expect(alphaSubmitDenied.matter).toBeNull();
      expect(alphaSubmitDenied.errors?.conflict).toBe(
        'Run and record a conflict check before opening this matter.',
      );
      const crossTenantDenied = await runWithActiveActorSession(alphaSession, async () =>
        saveMatterRecord(
          {
            ...baseNewInput,
            title: 'Forged Cross-Tenant Bypass',
            clientId: 'O-ALPHA-1',
            responsiblePartnerId: 'P-ALPHA-1',
            supervisingPartnerId: 'P-ALPHA-1',
            leadFeeEarnerId: 'P-ALPHA-1',
            teamMemberIds: ['P-ALPHA-1'],
          },
          { id: 'M-BRAVO-R536', byId: 'P-ALPHA-1', saveMode: 'submit_cleared' },
        ),
      );
      expect(crossTenantDenied.matter).toBeNull();
      expect(crossTenantDenied.errors?.access).toBeDefined();
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await taskRepo.clearTenantData(ctxA).catch(() => undefined);
      await intakeRepo.clearTenantData(ctxA).catch(() => undefined);
      await hrRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R537: refuses closing an unopened or Prospective matter (preventing close -> reopen -> Active bypass), allows closing/reopening an opened matter, and isolates across two tenants', async () => {
    const rawBase = JSON.parse(JSON.stringify(notALawFirmBaseConfig));
    setActiveTenantConfigForTesting(rawBase, {
      tenantId: 'not-a-law-firm',
      environment: 'test',
    });
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-ALPHA-1',
        tenantId: 'tenant-alpha',
        name: 'Alpha User',
        email: 'alpha@tenant-alpha.example',
        roles: ['fee_earner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r537-alpha',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-BRAVO-1',
        tenantId: 'tenant-bravo',
        name: 'Bravo User',
        email: 'bravo@tenant-bravo.example',
        roles: ['fee_earner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r537-bravo',
    });
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const hrRepo = getHrAndRbacRepository();
    const intakeRepo = getIntakeQuoteRepository();
    const taskRepo = getTaskWorkflowRepository();

    try {
      await resetAllDemoData('P-000001', testDataResetContext());
      const seed = loadCommittedSeedStore();
      const feeEarner = seed.people.find((p) => p.id === 'P-000002')!;
      const clientOrg = seed.organisations.find((o) => !o.mergedIntoId)!;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const feSession = {
        personId: feeEarner.id,
        tenantId: 'not-a-law-firm',
        tokenRoles: ['fee_earner'],
        mfaVerified: true,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(
          createSignedEntraSessionCookie({
            personId: feeEarner.id,
            tenantId: 'not-a-law-firm',
            oid: feeEarner.entraObjectId ?? '00000000-0000-4000-8000-000000000002',
            tid: '11111111-2222-3333-4444-000000000000',
            sub: feeEarner.id,
            email: 'fe-r537@notalawfirm.example',
            displayName: `${feeEarner.firstName} ${feeEarner.surname}`,
            entraRoles: ['fee_earner'],
            mappedRoles: ['fee_earner'],
            entraGroups: [],
            mfaVerified: true,
            amr: ['pwd', 'mfa'],
            authenticatedAt: nowIso,
            expiresAt,
          }),
        )!,
      };
      setTestEntraSessionOverride(feSession.verifiedSession);

      // Seed a Prospective matter that has no conflictCheckRecord (even with an openedAt placeholder date, e.g. seeded Prospective matter)
      const prospectiveMatterId = 'M-R537-PROSPECTIVE';
      const templateMatter = seed.matters.find((m) => m.id === 'M-000001')!;
      await matterRepo.putMatter(
        testTenantCtx(feeEarner.id),
        {
          ...structuredClone(templateMatter),
          id: prospectiveMatterId,
          matterNumber: 'MAT-R537-PROS',
          title: 'R537 Prospective Without Conflict Record',
          clientId: clientOrg.id,
          matterStatusId: 'matter_status.prospective',
          openedAt: '2026-01-10',
          conflictCheckStatus: 'Draft',
          conflictCheckRecord: undefined,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: feeEarner.id,
          teamMemberIds: [feeEarner.id, 'P-000001'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );

      // 1. Attempt close -> reopen bypass on Prospective matter MUST be refused on close and must NEVER become Active
      const closeProspectiveRes = await runWithActiveActorSession(feSession, async () =>
        updateMatterLifecycleStatusRecord(
          prospectiveMatterId,
          'close',
          { closedAt: '2026-11-19', reason: 'Bypass test' },
          feeEarner.id,
        ),
      );
      expect(closeProspectiveRes.matter).toBeNull();
      expect(closeProspectiveRes.errors?.matterStatusId).toBe(
        'This matter has not been opened. Delete or abandon it instead of closing it.',
      );
      const afterCloseAttempt = await matterRepo.getMatterById<import('../../src/domain/types').Matter>(
        testTenantCtx(feeEarner.id),
        prospectiveMatterId,
        { includeRestricted: true },
      );
      expect(afterCloseAttempt?.matterStatusId).toBe('matter_status.prospective');
      const reopenProspectiveRes = await runWithActiveActorSession(feSession, async () =>
        updateMatterLifecycleStatusRecord(
          prospectiveMatterId,
          'reopen',
          { reason: 'Bypass reopen check' },
          feeEarner.id,
        ),
      );
      expect(reopenProspectiveRes.matter).toBeNull();

      // 2. Also test draft matter with openedAt: null
      const draftNullOpened = await runWithActiveActorSession(feSession, async () =>
        saveMatterRecord(
          {
            title: 'R537 Draft With Null OpenedAt',
            clientId: clientOrg.id,
            practiceAreaId: 'work_type.real_estate_and_property',
            workTypeSubcategoryId: 'work_type.real_estate_and_property_commercial_property',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: feeEarner.id,
            teamMemberIds: [feeEarner.id, 'P-000001'],
          },
          { byId: feeEarner.id, saveMode: 'draft' },
        ),
      );
      const closeDraftRes = await runWithActiveActorSession(feSession, async () =>
        updateMatterLifecycleStatusRecord(
          draftNullOpened.matter!.id,
          'close',
          { closedAt: '2026-11-19', reason: 'Close draft' },
          feeEarner.id,
        ),
      );
      expect(closeDraftRes.matter).toBeNull();
      expect(closeDraftRes.errors?.matterStatusId).toBe(
        'This matter has not been opened. Delete or abandon it instead of closing it.',
      );

      // 3. Normal opened Active matter (with no blocking open key dates) still closes and reopens cleanly
      const openMatterId = 'M-R537-OPEN';
      await matterRepo.putMatter(
        testTenantCtx(feeEarner.id),
        {
          ...structuredClone(templateMatter),
          id: openMatterId,
          matterNumber: 'MAT-R537-OPEN',
          title: 'R537 Opened Active Matter',
          clientId: clientOrg.id,
          matterStatusId: 'matter_status.active',
          openedAt: '2026-01-10',
          amlStatus: 'Verified',
          conflictCheckStatus: 'Clear',
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: feeEarner.id,
          teamMemberIds: [feeEarner.id, 'P-000001'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      const closeOpenedRes = await runWithActiveActorSession(feSession, async () =>
        updateMatterLifecycleStatusRecord(
          openMatterId,
          'close',
          { reason: 'Normal close' },
          feeEarner.id,
        ),
      );
      expect(closeOpenedRes.matter?.matterStatusId).toBe('matter_status.closed');
      const reopenOpenedRes = await runWithActiveActorSession(feSession, async () =>
        updateMatterLifecycleStatusRecord(
          openMatterId,
          'reopen',
          { reason: 'Normal reopen' },
          feeEarner.id,
        ),
      );
      expect(reopenOpenedRes.matter?.matterStatusId).toBe('matter_status.active');

      // 4. Two-tenant isolation: cross-tenant close/reopen from Tenant Alpha targeting Tenant Bravo's matter fails closed
      setActiveTenantConfigForTesting(
        { ...rawBase, tenantId: 'tenant-bravo', hostingMode: 'multi_tenant' },
        { tenantId: 'tenant-bravo', environment: 'test' },
      );
      await partyRepo.putPerson(ctxB, { ...feeEarner, id: 'P-BRAVO-1', firstName: 'Bravo', surname: 'User' });
      await partyRepo.putOrganisation(ctxB, { ...clientOrg, id: 'O-BRAVO-1', legalName: 'Bravo Corp Ltd' });
      await matterRepo.putMatter(
        ctxB,
        {
          ...structuredClone(templateMatter),
          id: 'M-BRAVO-R537',
          matterNumber: 'BRV-537',
          title: 'Bravo Prospective Matter',
          clientId: 'O-BRAVO-1',
          matterStatusId: 'matter_status.prospective',
          openedAt: '2026-01-10',
          conflictCheckRecord: undefined,
          responsiblePartnerId: 'P-BRAVO-1',
          supervisingPartnerId: 'P-BRAVO-1',
          leadFeeEarnerId: 'P-BRAVO-1',
          teamMemberIds: ['P-BRAVO-1'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      setActiveTenantConfigForTesting(
        { ...rawBase, tenantId: 'tenant-alpha', hostingMode: 'multi_tenant' },
        { tenantId: 'tenant-alpha', environment: 'test' },
      );
      await partyRepo.putPerson(ctxA, {
        ...feeEarner,
        id: 'P-ALPHA-1',
        firstName: 'Alpha',
        surname: 'User',
        roles: ['fee_earner'],
      });
      await partyRepo.putOrganisation(ctxA, { ...clientOrg, id: 'O-ALPHA-1', legalName: 'Alpha Corp Ltd' });
      await matterRepo.putMatter(
        ctxA,
        {
          ...structuredClone(templateMatter),
          id: 'M-ALPHA-R537',
          matterNumber: 'ALP-537',
          title: 'Alpha Prospective Matter',
          clientId: 'O-ALPHA-1',
          matterStatusId: 'matter_status.prospective',
          openedAt: '2026-01-10',
          conflictCheckRecord: undefined,
          responsiblePartnerId: 'P-ALPHA-1',
          supervisingPartnerId: 'P-ALPHA-1',
          leadFeeEarnerId: 'P-ALPHA-1',
          teamMemberIds: ['P-ALPHA-1'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      const alphaSession = {
        personId: 'P-ALPHA-1',
        tenantId: 'tenant-alpha',
        tokenRoles: ['fee_earner'],
        mfaVerified: true,
        expiresAtMs: Date.parse(expiresAt),
        verifiedSession: verifySignedEntraSessionCookie(
          createSignedEntraSessionCookie({
            personId: 'P-ALPHA-1',
            tenantId: 'tenant-alpha',
            oid: '00000000-0000-4000-8000-00000000a537',
            tid: '11111111-2222-4333-8444-555555555555',
            sub: 'P-ALPHA-1',
            email: 'alpha537@tenant-alpha.example',
            displayName: 'Alpha User',
            entraRoles: ['fee_earner'],
            mappedRoles: ['fee_earner'],
            entraGroups: [],
            mfaVerified: true,
            amr: ['pwd', 'mfa'],
            authenticatedAt: nowIso,
            expiresAt,
          }),
        )!,
      };
      setTestEntraSessionOverride(alphaSession.verifiedSession);
      const alphaCloseOwn = await runWithActiveActorSession(alphaSession, async () =>
        updateMatterLifecycleStatusRecord('M-ALPHA-R537', 'close', { reason: 'Close' }, 'P-ALPHA-1'),
      );
      expect(alphaCloseOwn.matter).toBeNull();
      expect(alphaCloseOwn.errors?.matterStatusId).toBe(
        'This matter has not been opened. Delete or abandon it instead of closing it.',
      );
      const crossClose = await runWithActiveActorSession(alphaSession, async () =>
        updateMatterLifecycleStatusRecord('M-BRAVO-R537', 'close', { reason: 'Cross' }, 'P-ALPHA-1'),
      );
      expect(crossClose.matter).toBeNull();
      expect(crossClose.code).toBe('NOT_FOUND');
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await taskRepo.clearTenantData(ctxA).catch(() => undefined);
      await intakeRepo.clearTenantData(ctxA).catch(() => undefined);
      await hrRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });
  it('R526 two-tenant isolation: getMatterFinanceRows restricts non-finance:view actors to own/team matters in their verified tenant and rejects cross-tenant IDs and forged tenant claims', async () => {
    const rawBase = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../client-not-a-law-firm/config/base.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-ALPHA-FE',
        tenantId: 'tenant-alpha',
        name: 'Alpha Fee Earner',
        email: 'alpha-fe@tenant-alpha.example',
        roles: ['fee_earner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r526-a',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-BRAVO-FE',
        tenantId: 'tenant-bravo',
        name: 'Bravo Fee Earner',
        email: 'bravo-fe@tenant-bravo.example',
        roles: ['fee_earner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r526-b',
    });

    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const pmsRepo = getPmsRepository();
    const store = loadCommittedSeedStore();

    try {
      await pmsRepo.clearTenantData(ctxA).catch(() => undefined);
      await pmsRepo.clearTenantData(ctxB).catch(() => undefined);
      await matterRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);

      const feTemplate = store.people.find((p) => p.id === 'P-000002')!;
      const partnerTemplate = store.people.find((p) => p.id === 'P-000001')!;
      const orgTemplate = store.organisations.find((o) => o.id === 'O-000001')!;
      const matterTemplate = store.matters.find((m) => m.id === 'M-000001')!;

      await partyRepo.putPeople(ctxA, [
        {
          ...feTemplate,
          id: 'P-ALPHA-FE',
          firstName: 'Alpha',
          surname: 'FeeEarner',
          roles: ['fee_earner'],
          permissionOverrides: undefined,
        },
        {
          ...partnerTemplate,
          id: 'P-ALPHA-PARTNER',
          firstName: 'Alpha',
          surname: 'Partner',
          roles: ['partner', 'fee_earner'],
          permissionOverrides: undefined,
        },
      ]);
      await partyRepo.putOrganisation(ctxA, {
        ...orgTemplate,
        id: 'O-ALPHA-R526',
        legalName: 'Alpha Client Ltd',
      });
      await partyRepo.putPerson(ctxB, {
        ...feTemplate,
        id: 'P-BRAVO-FE',
        firstName: 'Bravo',
        surname: 'FeeEarner',
        roles: ['fee_earner'],
        permissionOverrides: undefined,
      });
      await partyRepo.putOrganisation(ctxB, {
        ...orgTemplate,
        id: 'O-BRAVO-R526',
        legalName: 'Bravo Client Ltd',
      });

      // Tenant Alpha has two linked unrestricted matters: OWN (owned by P-ALPHA-FE) and OTHER (owned only by P-ALPHA-PARTNER)
      await matterRepo.putMatter(
        ctxA,
        {
          ...matterTemplate,
          id: 'M-ALPHA-OWN',
          matterNumber: 'PEN001-0001',
          title: 'Alpha Own Matter',
          clientId: 'O-ALPHA-R526',
          responsiblePartnerId: 'P-ALPHA-PARTNER',
          supervisingPartnerId: 'P-ALPHA-PARTNER',
          leadFeeEarnerId: 'P-ALPHA-FE',
          teamMemberIds: ['P-ALPHA-FE'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await matterRepo.putMatter(
        ctxA,
        {
          ...matterTemplate,
          id: 'M-ALPHA-OTHER',
          matterNumber: 'PRI001-0001',
          title: 'Alpha Non-Team Matter',
          clientId: 'O-ALPHA-R526',
          responsiblePartnerId: 'P-ALPHA-PARTNER',
          supervisingPartnerId: 'P-ALPHA-PARTNER',
          leadFeeEarnerId: 'P-ALPHA-PARTNER',
          teamMemberIds: ['P-ALPHA-PARTNER'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await matterRepo.putMatter(
        ctxB,
        {
          ...matterTemplate,
          id: 'M-BRAVO-OWN',
          matterNumber: 'SEV001-0001',
          title: 'Bravo Own Matter',
          clientId: 'O-BRAVO-R526',
          responsiblePartnerId: 'P-BRAVO-FE',
          supervisingPartnerId: 'P-BRAVO-FE',
          leadFeeEarnerId: 'P-BRAVO-FE',
          teamMemberIds: ['P-BRAVO-FE'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );

      await pmsRepo.putPmsLink(ctxA, {
        id: 'PMSL-ALPHA-OWN',
        entityType: 'matter',
        onesquaredId: 'M-ALPHA-OWN',
        pmsCode: 'PEN001-0001',
        matchedBy: 'manual',
        matchedAt: '2026-11-19T10:00:00.000Z',
      });
      await pmsRepo.putPmsLink(ctxA, {
        id: 'PMSL-ALPHA-OTHER',
        entityType: 'matter',
        onesquaredId: 'M-ALPHA-OTHER',
        pmsCode: 'PRI001-0001',
        matchedBy: 'manual',
        matchedAt: '2026-11-19T10:00:00.000Z',
      });
      await pmsRepo.putPmsLink(ctxB, {
        id: 'PMSL-BRAVO-OWN',
        entityType: 'matter',
        onesquaredId: 'M-BRAVO-OWN',
        pmsCode: 'SEV001-0001',
        matchedBy: 'manual',
        matchedAt: '2026-11-19T10:00:00.000Z',
      });

      const extractMeta = {
        asAtDate: '2026-10-31',
        sourceFile: 'invented-pms.xlsx',
        importedAt: '2026-11-19T10:00:00.000Z',
      };
      await pmsRepo.importExtractDataset(ctxA, {
        extractInfo: extractMeta,
        feeEarners: [
          {
            fee_earner_id: 'FE001',
            initials: 'AM',
            first_name: 'Alex',
            last_name: 'Morgan',
            email: 'alex.morgan@tenant-alpha.example',
            grade: 'Partner',
            department: 'Corporate',
            standard_hourly_rate: 350,
            annual_target_hours: 1200,
            annual_target_fees: 350000,
            active: 'Yes',
          },
        ],
        clients: [
          {
            client_code: 'PEN001',
            client_name: 'Alpha Client Ltd',
            client_type: 'Organisation',
            company_number: '10000001',
            email: 'accounts@alpha.example',
            phone: '029 2018 0100',
            billing_address: '1 High Street',
            postcode: 'CF10 1AA',
            client_partner_id: 'FE001',
            credit_terms_days: 30,
            credit_limit: 50000,
            rate_discount_pct: 0,
            date_opened: '2025-01-15',
            sector: 'Industrial',
            crm_match_on: 'company_number',
            status: 'Active',
          },
        ],
        matters: [
          {
            matter_code: 'PEN001-0001',
            client_code: 'PEN001',
            matter_description: 'Alpha Own Financial',
            work_type: 'M&A',
            practice_area: 'Corporate',
            responsible_partner_id: 'FE001',
            fee_earner_id: 'FE001',
            billing_basis: 'Hourly Rate',
            fixed_fee_amount: 0,
            fee_estimate: 10000,
            estimate_alert_pct: 80,
            date_opened: '2026-01-01',
            date_closed: null,
            status: 'Open',
            billing_frequency: 'Monthly',
            client_reference: 'REF-OWN',
            third_party_payer: '',
          },
          {
            matter_code: 'PRI001-0001',
            client_code: 'PEN001',
            matter_description: 'Alpha Other Financial',
            work_type: 'M&A',
            practice_area: 'Corporate',
            responsible_partner_id: 'FE001',
            fee_earner_id: 'FE001',
            billing_basis: 'Hourly Rate',
            fixed_fee_amount: 0,
            fee_estimate: 20000,
            estimate_alert_pct: 80,
            date_opened: '2026-01-01',
            date_closed: null,
            status: 'Open',
            billing_frequency: 'Monthly',
            client_reference: 'REF-OTHER',
            third_party_payer: '',
          },
        ],
        feeEstimates: [],
        invoices: [],
        payments: [],
        timeEntries: [
          {
            time_id: 'T-OWN-1',
            matter_code: 'PEN001-0001',
            fee_earner_id: 'FE001',
            date: '2026-10-15',
            activity: 'Drafting',
            narrative: 'Drafting agreement',
            minutes: 60,
            units: 10,
            hours: 1,
            rate: 350,
            value: 1200,
            chargeable: 'Y',
            billed_status: 'Unbilled',
            invoice_number: null,
            billed_value: 0,
            write_off_value: 0,
          },
          {
            time_id: 'T-OTHER-1',
            matter_code: 'PRI001-0001',
            fee_earner_id: 'FE001',
            date: '2026-10-15',
            activity: 'Review',
            narrative: 'Reviewing papers',
            minutes: 120,
            units: 20,
            hours: 2,
            rate: 350,
            value: 9900,
            chargeable: 'Y',
            billed_status: 'Unbilled',
            invoice_number: null,
            billed_value: 0,
            write_off_value: 0,
          },
        ],
        disbursements: [],
        clientAccount: [],
      });
      await pmsRepo.importExtractDataset(ctxB, {
        extractInfo: extractMeta,
        feeEarners: [
          {
            fee_earner_id: 'FE003',
            initials: 'BM',
            first_name: 'Bravo',
            last_name: 'Earner',
            email: 'bravo.earner@tenant-bravo.example',
            grade: 'Partner',
            department: 'Commercial',
            standard_hourly_rate: 350,
            annual_target_hours: 1200,
            annual_target_fees: 350000,
            active: 'Yes',
          },
        ],
        clients: [
          {
            client_code: 'SEV001',
            client_name: 'Bravo Client Ltd',
            client_type: 'Organisation',
            company_number: '20000002',
            email: 'accounts@bravo.example',
            phone: '029 2018 0200',
            billing_address: '2 High Street',
            postcode: 'CF10 1AA',
            client_partner_id: 'FE003',
            credit_terms_days: 30,
            credit_limit: 50000,
            rate_discount_pct: 0,
            date_opened: '2025-01-15',
            sector: 'Industrial',
            crm_match_on: 'company_number',
            status: 'Active',
          },
        ],
        matters: [
          {
            matter_code: 'SEV001-0001',
            client_code: 'SEV001',
            matter_description: 'Bravo Own Financial',
            work_type: 'Contract',
            practice_area: 'Commercial',
            responsible_partner_id: 'FE003',
            fee_earner_id: 'FE003',
            billing_basis: 'Fixed Fee',
            fixed_fee_amount: 0,
            fee_estimate: 15000,
            estimate_alert_pct: 80,
            date_opened: '2026-01-01',
            date_closed: null,
            status: 'Open',
            billing_frequency: 'Monthly',
            client_reference: 'REF-BRV',
            third_party_payer: '',
          },
        ],
        feeEstimates: [],
        invoices: [],
        payments: [],
        timeEntries: [
          {
            time_id: 'T-BRV-1',
            matter_code: 'SEV001-0001',
            fee_earner_id: 'FE003',
            date: '2026-10-15',
            activity: 'Drafting',
            narrative: 'Bravo drafting',
            minutes: 60,
            units: 10,
            hours: 1,
            rate: 350,
            value: 5500,
            chargeable: 'Y',
            billed_status: 'Unbilled',
            invoice_number: null,
            billed_value: 0,
            write_off_value: 0,
          },
        ],
        disbursements: [],
        clientAccount: [],
      });

      setActiveTenantConfigForTesting(
        { ...rawBase, tenantId: 'tenant-alpha', hostingMode: 'multi_tenant' },
        { tenantId: 'tenant-alpha', environment: 'test' },
      );

      const feRowsA = await getMatterFinanceRows(ctxA);
      expect(isActionDenied(feRowsA)).toBe(false);
      if (!isActionDenied(feRowsA)) {
        expect(feRowsA.allMatterFins.map((r) => r.matter_code)).toEqual(['PEN001-0001']);
      }

      // Tampered Tenant A non-team matter ID and tampered Tenant B matter ID are both rejected
      const nonTeamExplicitA = await getMatterFinanceRows(ctxA, ['M-ALPHA-OTHER']);
      expect(isActionDenied(nonTeamExplicitA)).toBe(true);
      if (isActionDenied(nonTeamExplicitA)) {
        expect(nonTeamExplicitA.code).toBe('FORBIDDEN');
      }

      const tamperedBravoMatterA = await getMatterFinanceRows(ctxA, ['M-BRAVO-OWN']);
      expect(isActionDenied(tamperedBravoMatterA)).toBe(true);
      if (isActionDenied(tamperedBravoMatterA)) {
        expect(tamperedBravoMatterA.code).toBe('FORBIDDEN');
      }

      // Mismatched tenantId on TenantContext fails at database layer; forged session tenant claim throws TENANCY_FORGERY_DETECTED
      await expect(
        getMatterFinanceRows(Object.freeze({ ...ctxA, tenantId: 'tenant-bravo' })),
      ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED|TENANCY_FORGERY_DETECTED|42501/i);
      await expect(
        runWithActiveActorSession(
          {
            personId: 'P-ALPHA-FE',
            tenantId: 'tenant-bravo',
            tokenRoles: ['fee_earner'],
            expiresAtMs: Date.now() + 60_000,
          },
          () => getMatterFinanceRows('P-ALPHA-FE'),
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await pmsRepo.clearTenantData(ctxA).catch(() => undefined);
      await pmsRepo.clearTenantData(ctxB).catch(() => undefined);
      await matterRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);
    }
  });

  it('R524: before_matter_open_hook_failed logs extensionId + errorCode only (never raw reason), billing warnings use ctx.correlationId, and tenantRuntime/docGen logs include tenantId and sanitise messages', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = loadCommittedSeedStore();
      await resetAllDemoData('P-000001', testDataResetContext());
      const sessionPayload = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000001',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '11111111-2222-4333-8444-000000000000',
          sub: 'P-000001',
          email: 'rhian.morgan@notalawfirm.example',
          displayName: 'Rhian Morgan',
          entraRoles: ['partner', 'managing_partner'],
          mappedRoles: ['partner', 'managing_partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      setTestEntraSessionOverride(sessionPayload);
      const ctx = resolveCurrentTenantContext(
        createVerifiedSessionActorFromEntraSession(sessionPayload, {
          correlationId: 'corr-r524-verified-context',
        }),
      );

      // 1. Trigger unassigned billing task warning using ctx (expects ctx.correlationId, never corr-bill-task-*)
      const linkedMatter = store.matters.find((m) => m.id === 'M-000001')!;
      await getMatterRepository().putMatter(
        ctx,
        {
          ...linkedMatter,
          responsiblePartnerId: null,
          supervisingPartnerId: null,
          leadFeeEarnerId: null,
          teamMemberIds: ['P-000001'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await runWithActiveActorSession(
        {
          personId: 'P-000001',
          tenantId: 'not-a-law-firm',
          tokenRoles: ['partner', 'managing_partner'],
          mfaVerified: true,
          expiresAtMs: Date.now() + 3600_000,
          verifiedSession: sessionPayload,
        },
        () => requestMatterBill('PEN001-0001', ctx),
      );
      const billWarnLogs = warnSpy.mock.calls
        .map((c) => String(c[0] ?? ''))
        .filter((s) => s.includes('draft_bill_approval_task_unassigned'));
      expect(billWarnLogs.length).toBeGreaterThanOrEqual(1);
      expect(billWarnLogs[0]).toContain('corr-r524-verified-context');
      expect(billWarnLogs[0]).not.toMatch(/corr-bill-task-/);

      // 2. Inject a beforeMatterOpen throwing hook containing sensitive email/secret text and assert raw reason is NEVER logged
      const host = getPlatformExtensionHost();
      const origExec = host.executeMatterCostsHook.bind(host);
      host.executeMatterCostsHook = async () => ({
        allowProceed: false,
        requiresPartnerSignOff: true,
        governanceWarnings: [
          'Hook "beforeMatterOpen" in extension "nalf-matter-costs-governance" failed: Bearer secret-jwt-token client@confidential.example',
        ],
      });
      try {
        await runWithActiveActorSession(
          {
            personId: 'P-000001',
            tenantId: 'not-a-law-firm',
            tokenRoles: ['partner', 'managing_partner'],
            mfaVerified: true,
            expiresAtMs: Date.now() + 3600_000,
            verifiedSession: sessionPayload,
          },
          () =>
            signOffMatterCostsRecord('M-000001', 'P-000001'),
        );
      } finally {
        host.executeMatterCostsHook = origExec;
      }

      const hookErrLogs = errSpy.mock.calls
        .map((c) => String(c[0] ?? ''))
        .filter((s) => s.includes('before_matter_open_hook_failed'));
      expect(hookErrLogs.length).toBeGreaterThanOrEqual(1);
      const parsedHookErr = JSON.parse(hookErrLogs[0]!) as Record<string, unknown>;
      expect(parsedHookErr.extensionId).toBe('nalf-matter-costs-governance');
      expect(parsedHookErr.errorCode).toBeDefined();
      expect(parsedHookErr.errorMessage).toBeUndefined();
      expect(hookErrLogs[0]).not.toContain('client@confidential.example');
      expect(hookErrLogs[0]).not.toContain('secret-jwt-token');
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
      setTestEntraSessionOverride(null);
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R515 two-tenant isolation: merge repoints register_records in verified tenant only and rejects forged tenant claims', async () => {
    const ctxA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-ALPHA-ADM',
        tenantId: 'tenant-alpha',
        name: 'Alpha Admin',
        email: 'alpha-admin@tenant-alpha.example',
        roles: ['admin'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r515-a',
    });
    const ctxB = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-BRAVO-ADM',
        tenantId: 'tenant-bravo',
        name: 'Bravo Admin',
        email: 'bravo-admin@tenant-bravo.example',
        roles: ['admin'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r515-b',
    });

    const partyRepo = getPartyRepository();
    const regRepo = getRegisterRepository();
    const store = loadCommittedSeedStore();
    const contactTemplate = store.people.find((p) => !p.isEmployee)!;
    const orgTemplate = store.organisations[0]!;

    try {
      await regRepo.clearTenantData(ctxA).catch(() => undefined);
      await regRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);

      const pSurv = { ...contactTemplate, id: 'P-R515-SURV', isEmployee: false, employment: null };
      const pLose = { ...contactTemplate, id: 'P-R515-LOSE', isEmployee: false, employment: null };
      const oSurv = { ...orgTemplate, id: 'O-R515-SURV', legalName: 'R515 Survivor Org Ltd' };
      const oLose = { ...orgTemplate, id: 'O-R515-LOSE', legalName: 'R515 Duplicate Org Ltd' };

      await partyRepo.putPeople(ctxA, [pSurv, pLose]);
      await partyRepo.putOrganisation(ctxA, oSurv);
      await partyRepo.putOrganisation(ctxA, oLose);

      await partyRepo.putPeople(ctxB, [pSurv, pLose]);
      await partyRepo.putOrganisation(ctxB, oSurv);
      await partyRepo.putOrganisation(ctxB, oLose);

      await regRepo.createRegisterRecord(
        ctxA,
        {
          id: 'REG-R515-ISO-1',
          registerTypeKey: 'complaint',
          reference: 'CMP-R515-A',
          title: 'Alpha Register Record',
          status: 'open',
          matterId: null,
          enquiryId: null,
          personId: 'P-R515-LOSE',
          organisationId: 'O-R515-LOSE',
          ownerId: 'P-ALPHA-ADM',
          assignedApproverId: null,
          dueAt: null,
          reviewAt: null,
          reminderScheduleDays: [],
          fieldValues: {
            complainantPersonId: 'P-R515-LOSE',
            nestedParty: { id: 'P-R515-LOSE' },
          },
          createdById: 'P-ALPHA-ADM',
        },
        { recordInitialTransition: false },
      );

      await regRepo.createRegisterRecord(
        ctxB,
        {
          id: 'REG-R515-ISO-1',
          registerTypeKey: 'complaint',
          reference: 'CMP-R515-B',
          title: 'Bravo Register Record',
          status: 'open',
          matterId: null,
          enquiryId: null,
          personId: 'P-R515-LOSE',
          organisationId: 'O-R515-LOSE',
          ownerId: 'P-BRAVO-ADM',
          assignedApproverId: null,
          dueAt: null,
          reviewAt: null,
          reminderScheduleDays: [],
          fieldValues: {
            complainantPersonId: 'P-R515-LOSE',
            nestedParty: { id: 'P-R515-LOSE' },
          },
          createdById: 'P-BRAVO-ADM',
        },
        { recordInitialTransition: false },
      );

      await partyRepo.executeMergeInTransaction(ctxA, {
        recordType: 'person',
        survivor: pSurv,
        merged: pLose,
      });
      await partyRepo.executeMergeInTransaction(ctxA, {
        recordType: 'organisation',
        survivor: oSurv,
        merged: oLose,
      });

      const alphaRec = await regRepo.getRegisterRecordById(ctxA, 'REG-R515-ISO-1', {
        includeRestricted: true,
      });
      const bravoRec = await regRepo.getRegisterRecordById(ctxB, 'REG-R515-ISO-1', {
        includeRestricted: true,
      });
      expect(alphaRec?.personId).toBe('P-R515-SURV');
      expect(alphaRec?.organisationId).toBe('O-R515-SURV');
      expect(alphaRec?.fieldValues.complainantPersonId).toBe('P-R515-SURV');
      expect(alphaRec?.fieldValues.nestedParty).toEqual({ id: 'P-R515-SURV' });
      expect(alphaRec?.rowVersion).toBeGreaterThan(1);
      await expect(
        regRepo.updateRegisterRecordDetails(ctxA, {
          recordId: 'REG-R515-ISO-1',
          expectedRowVersion: 1,
          title: 'Stale pre-merge write in Alpha',
          updatedById: 'P-ALPHA-ADM',
        }),
      ).rejects.toThrow(/modified concurrently/);
      // Bravo remains untouched on its own tenant DB
      expect(bravoRec?.personId).toBe('P-R515-LOSE');
      expect(bravoRec?.organisationId).toBe('O-R515-LOSE');
      expect(bravoRec?.fieldValues.complainantPersonId).toBe('P-R515-LOSE');
      expect(bravoRec?.fieldValues.nestedParty).toEqual({ id: 'P-R515-LOSE' });
      expect(bravoRec?.rowVersion).toBe(1);

      // Forged tenant claim fails at PostgreSQL pool/ROLE boundary
      await expect(
        partyRepo.executeMergeInTransaction(
          Object.freeze({ ...ctxA, tenantId: 'tenant-bravo' }),
          {
            recordType: 'person',
            survivor: pSurv,
            merged: pLose,
          },
        ),
      ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED|42501/i);
    } finally {
      await regRepo.clearTenantData(ctxA).catch(() => undefined);
      await regRepo.clearTenantData(ctxB).catch(() => undefined);
      await partyRepo.clearTenantData(ctxA).catch(() => undefined);
      await partyRepo.clearTenantData(ctxB).catch(() => undefined);
    }
  });

  it('R576: matter opening gate resolves prospective, cmi_incomplete, and active by systemKey even when labels are renamed and fails closed if missing', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testTenantCtx('P-000004');
    const catRepo = getCatalogueRepository();
    try {
      const values = await catRepo.listAllChoiceValues<{
        id: string;
        listKey: string;
        label: string;
        systemKey?: string;
        sortOrder: number;
        active: boolean;
      }>(ctx);
      const renamedValues = values.map((v) => {
        if (v.listKey !== 'matter_status') return v;
        if (v.systemKey === 'prospective') return { ...v, label: 'Pre-opening' };
        if (v.systemKey === 'cmi_incomplete') return { ...v, label: 'Pending CDD' };
        if (v.systemKey === 'active') return { ...v, label: 'Open' };
        return v;
      });
      await catRepo.putChoiceValues(ctx, renamedValues);

      const seed = loadCommittedSeedStore();
      const template = seed.matters.find((m) => m.id === 'M-000004')!;
      const {
        id: _id,
        engagementLetterStatus: _els,
        engagementLetterSignedAt: _elsa,
        ...baseMatter
      } = template;
      void _id;
      void _els;
      void _elsa;

      await runAsTestActor('P-000004', async () => {
        // 1. Draft save under renamed 'Prospective / Enquiry' must stay prospective, NEVER Active
        const draftSave = await saveMatterRecord(
          {
            ...baseMatter,
            matterNumber: 'DRAFT',
            title: 'R576 Renamed Prospective Draft',
            matterStatusId: undefined,
            recordStatusId: undefined,
          },
          { byId: 'P-000004', saveMode: 'draft' },
        );
        expect(draftSave.errors).toBeUndefined();
        expect(draftSave.matter?.matterStatusId).toBe(
          'matter_status.prospective_enquiry',
        );

        // 2. Attempt to open without conflict check or risk assessment MUST still invoke opening gate and fail closed
        const gatedSave = await saveMatterRecord(
          {
            ...baseMatter,
            matterNumber: 'MAT-R576-GATE',
            title: 'R576 Missing Conflict Check Open Attempt',
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            conflictCheckRecord: undefined,
            fieldValues: {},
          },
          { byId: 'P-000004', saveMode: 'submit_cleared' },
        );
        expect(gatedSave.matter).toBeNull();
        expect(Object.keys(gatedSave.errors ?? {}).length).toBeGreaterThan(0);

        // 3. Removing prospective systemKey must fail closed (never fall back to Active)
        const brokenValues = renamedValues.map((v) =>
          v.listKey === 'matter_status' && v.systemKey === 'prospective'
            ? { ...v, systemKey: undefined }
            : v,
        );
        await catRepo.putChoiceValues(ctx, brokenValues);

        const missingKeySave = await saveMatterRecord(
          {
            ...baseMatter,
            matterNumber: 'DRAFT',
            title: 'R576 Missing SystemKey Fail Closed',
          },
          { byId: 'P-000004', saveMode: 'draft' },
        );
        expect(missingKeySave.matter).toBeNull();
        expect(Object.keys(missingKeySave.errors ?? {}).length).toBeGreaterThan(0);
      });
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R589: saveMatterRecord ignores client-supplied conflictCheckDate and openedAt and stamps tenant-local date on opening', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const seed = loadCommittedSeedStore();
    const template = seed.matters.find((m) => m.id === 'M-000004')!;
    const {
      id: _id,
      openedAt: _opened,
      conflictCheckDate: _ccDate,
      matterStatusId: _msId,
      recordStatusId: _rsId,
      engagementLetterStatus: _els,
      engagementLetterSignedAt: _elsa,
      ...baseMatter
    } = template;
    void _id;
    void _opened;
    void _ccDate;
    void _msId;
    void _rsId;
    void _els;
    void _elsa;
    const clearedConflict = {
      status: 'Cleared' as const,
      outcomeLabel: 'Cleared by fee earner' as const,
      declarationConfirmed: true,
      reviewerMessage: '',
      lastRunAtDisplay: '19 Nov 2026',
      lastRunById: 'P-000004',
      lastRunByName: 'Catrin Williams',
      submittedAtDisplay: '19 Nov 2026',
      submittedById: 'P-000004',
      submittedByName: 'Catrin Williams',
      approvedAtDisplay: null,
      approvedById: null,
      approvedByName: null,
      parties: [],
      matches: [],
      comments: [],
      runs: [],
    };

    try {
      await runAsTestActor('P-000004', async () => {
        const draftSave = await saveMatterRecord(
          {
            ...baseMatter,
            matterNumber: 'DRAFT',
            title: 'R589 Backdate Draft',
            conflictCheckDate: '1999-02-02',
            openedAt: '1999-01-01',
          },
          { byId: 'P-000004', saveMode: 'draft' },
        );
        expect(draftSave.errors).toBeUndefined();
        expect(draftSave.matter?.conflictCheckDate).not.toBe('1999-02-02');
        expect(draftSave.matter?.openedAt).toBeNull();

        const r589SignedCopy = await uploadEvidenceArtifactRecord(
          {
            subjectType: 'matter',
            subjectId: draftSave.matter!.id,
            purpose: 'engagement_signed',
            fileName: 'r589-signed.pdf',
            contentType: 'application/pdf',
            bytes: Buffer.from('%PDF-1.4\n% R589 signed engagement\n%%EOF\n'),
          },
          'P-000004',
        );
        if (!r589SignedCopy.ok) throw new Error(r589SignedCopy.message);
        await recordEngagementLetterSignedRecord(
          {
            matterId: draftSave.matter!.id,
            evidenceArtifactId: r589SignedCopy.artifact.id,
            status: 'Signed & returned',
          },
          'P-000004',
        );

        const openSave = await saveMatterRecord(
          {
            ...baseMatter,
            id: draftSave.matter!.id,
            matterNumber: 'DRAFT',
            title: 'R589 Backdate Open',
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            conflictCheckDate: '1999-02-02',
            openedAt: '1999-01-01',
            conflictCheckRecord: clearedConflict,
          },
          { id: draftSave.matter!.id, byId: 'P-000004', saveMode: 'submit_cleared' },
        );
        expect(openSave.errors).toBeUndefined();
        expect(openSave.matter?.conflictCheckDate).not.toBe('1999-02-02');
        expect(openSave.matter?.openedAt).not.toBe('1999-01-01');
        expect(openSave.matter?.openedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      });
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R592: enquiry urgency SLA, close reasons, and automatic contact/draft tasks use systemKey and autoTrigger rather than labels or title prefixes', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testTenantCtx('P-000004');
    const catRepo = getCatalogueRepository();
    const taskRepo = getTaskWorkflowRepository();
    try {
      const values = await catRepo.listAllChoiceValues<{
        id: string;
        listKey: string;
        label: string;
        systemKey?: string;
        sortOrder: number;
        active: boolean;
      }>(ctx);
      const renamedValues = values.map((v) => {
        if (v.listKey === 'enquiry_urgency' && v.systemKey === 'emergency') {
          return { ...v, label: 'Level 1 Critical' };
        }
        if (v.listKey === 'task_priority' && v.systemKey === 'urgent') {
          return { ...v, label: 'P1 Now' };
        }
        if (v.listKey === 'enquiry_close_reason' && v.systemKey === 'referred_out') {
          return { ...v, label: 'Sent to Specialist Counsel' };
        }
        if (v.listKey === 'task_type' && v.systemKey === 'call_back') {
          return { ...v, label: 'Initial Telephone Call' };
        }
        if (v.listKey === 'task_type' && v.systemKey === 'general') {
          return { ...v, label: 'General Admin' };
        }
        return v;
      });
      await catRepo.putChoiceValues(ctx, renamedValues);

      const seed = loadCommittedSeedStore();
      const templateEnq = seed.enquiries.find((e) => e.status === 'New')!;

      await runAsTestActor('P-000004', async () => {
        // 1. Emergency urgency (renamed label) must assign Urgent priority ('task_priority.urgent') & 2h emergency SLA
        const createdEnq = await saveEnquiryRecord(
          {
            firstName: 'R592',
            lastName: 'Prospect',
            email: 'r592.prospect@outside.example',
            phone: '029 2000 5920',
            channelId: templateEnq.channelId,
            practiceAreaId: templateEnq.practiceAreaId,
            summary: 'Urgent injunctive relief',
            notes: 'Needs urgent contact',
            urgencyId: 'enquiry_urgency.emergency',
            privacyNoticeGiven: true,
          },
          { byId: 'P-000004' },
        );
        expect(createdEnq.error).toBeUndefined();
        const enqId = createdEnq.enquiry!.id;

        const tasks = await taskRepo.listAllTasksUnfiltered(ctx);
        const contactTask = tasks.find(
          (t) =>
            t.linkedRecords.some(
              (r) => r.recordType === 'enquiry' && r.recordId === enqId,
            ) && t.autoTrigger === 'enquiry_contact',
        )!;
        expect(contactTask).toBeDefined();
        expect(contactTask.priorityId).toBe('task_priority.urgent');

        // Rename contact task title & taskTypeId away from legacy strings; keep autoTrigger: 'enquiry_contact'
        await taskRepo.putTask(ctx, {
          ...contactTask,
          title: 'Initial Telephone Follow-up (Renamed)',
          taskTypeId: 'task_type.general',
        });

        // Reassign enquiry -> renamed contact task moves via autoTrigger
        const assignRes = await assignEnquiryRecord(enqId, 'P-000002', undefined, 'P-000004');
        expect(assignRes.error).toBeUndefined();
        const taskAfterAssign = await taskRepo.getTaskById(ctx, contactTask.id, {
          includeRestricted: true,
        });
        expect(taskAfterAssign?.assignedPersonId).toBe('P-000002');

        // Close as Referred out without explicit closeReasonId -> resolves by systemKey 'referred_out'
        // and closes renamed contact task via autoTrigger
        const closeRes = await closeEnquiryRecord(
          enqId,
          {
            targetStatus: 'Referred out',
            referredToName: 'Specialist Chambers',
          },
          'P-000004',
        );
        expect(closeRes.error).toBeUndefined();
        expect(closeRes.enquiry?.closeReasonId).toBe(
          'enquiry_close_reason.referred_out',
        );
        const taskAfterClose = await taskRepo.getTaskById(ctx, contactTask.id, {
          includeRestricted: true,
        });
        expect(taskAfterClose?.status).toBe('Done');

        // 2. Conflict draft task uses autoTrigger: 'conflict_check_draft' rather than title prefix
        const baseMatter = seed.matters.find((m) => m.id === 'M-000004')!;
        const {
          id: _mid,
          engagementLetterStatus: _r592Els,
          engagementLetterSignedAt: _r592Elsa,
          ...matterTemplate
        } = baseMatter;
        void _mid;
        void _r592Els;
        void _r592Elsa;
        const draftMatter = await saveMatterRecord(
          {
            ...matterTemplate,
            matterNumber: 'DRAFT',
            title: 'R592 Draft Task AutoTrigger',
          },
          { byId: 'P-000004', saveMode: 'draft' },
        );
        expect(draftMatter.errors).toBeUndefined();
        const matterId = draftMatter.matter!.id;
        const r592SignedCopy = await uploadEvidenceArtifactRecord(
          {
            subjectType: 'matter',
            subjectId: matterId,
            purpose: 'engagement_signed',
            fileName: 'r592-signed.pdf',
            contentType: 'application/pdf',
            bytes: Buffer.from('%PDF-1.4\n% R592 signed engagement\n%%EOF\n'),
          },
          'P-000004',
        );
        if (!r592SignedCopy.ok) throw new Error(r592SignedCopy.message);
        await recordEngagementLetterSignedRecord(
          {
            matterId,
            evidenceArtifactId: r592SignedCopy.artifact.id,
            status: 'Signed & returned',
          },
          'P-000004',
        );
        const draftTasks = await taskRepo.listAllTasksUnfiltered(ctx);
        const conflictDraftTask = draftTasks.find((t) =>
          t.linkedRecords.some(
            (r) => r.recordType === 'matter' && r.recordId === matterId,
          ),
        )!;
        expect(conflictDraftTask).toBeDefined();
        expect(conflictDraftTask.autoTrigger).toBe('conflict_check_draft');

        await taskRepo.putTask(ctx, {
          ...conflictDraftTask,
          title: 'Custom Compliance Draft Task Name',
        });

        const clearedMatter = await saveMatterRecord(
          {
            ...matterTemplate,
            id: matterId,
            matterNumber: 'DRAFT',
            title: 'R592 Draft Task AutoTrigger',
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            conflictCheckRecord: matterTemplate.conflictCheckRecord ?? {
              status: 'Cleared' as const,
              outcomeLabel: 'Cleared by fee earner' as const,
              declarationConfirmed: true,
              reviewerMessage: '',
              lastRunAtDisplay: '19 Nov 2026',
              lastRunById: 'P-000004',
              lastRunByName: 'Catrin Williams',
              submittedAtDisplay: '19 Nov 2026',
              submittedById: 'P-000004',
              submittedByName: 'Catrin Williams',
              approvedAtDisplay: null,
              approvedById: null,
              approvedByName: null,
              parties: [],
              matches: [],
              comments: [],
              runs: [],
            },
          },
          { id: matterId, byId: 'P-000004', saveMode: 'submit_cleared' },
        );
        expect(clearedMatter.errors).toBeUndefined();
        const completedDraftTask = await taskRepo.getTaskById(
          ctx,
          conflictDraftTask.id,
          { includeRestricted: true },
        );
        expect(completedDraftTask?.status).toBe('Done');
      });
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R600 & R616: draft save and re-referral leave manual conflict tasks and Risk review tasks intact, update Risk review task on re-referral, complete it on conflict approval, and clear stale draft conflictCheckDate', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testTenantCtx('P-000004');
    const taskRepo = getTaskWorkflowRepository();
    const matterRepo = getMatterRepository();
    const seed = loadCommittedSeedStore();
    const baseMatter = seed.matters.find((m) => m.id === 'M-000004')!;
    const {
      id: _id,
      openedAt: _opened,
      conflictCheckDate: _ccDate,
      matterStatusId: _msId,
      recordStatusId: _rsId,
      engagementLetterStatus: _els,
      engagementLetterSignedAt: _elsa,
      ...matterTemplate
    } = baseMatter;
    void _id;
    void _opened;
    void _ccDate;
    void _msId;
    void _rsId;
    void _els;
    void _elsa;

    try {
      let referredMatterId = '';
      let riskReviewTaskId = '';
      let manualTaskId = '';

      await runAsTestActor('P-000004', async () => {
        // 1. Initial referral creates Risk referral review task with autoTrigger: 'conflict_check_review'
        const firstReferral = await saveMatterRecord(
          {
            ...matterTemplate,
            matterNumber: 'DRAFT',
            title: 'R600 Referred Matter',
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            conflictCheckRecord: {
              status: 'Referred' as const,
              outcomeLabel: 'Referred to risk for review' as const,
              declarationConfirmed: false,
              reviewerMessage: 'Initial referral note for Risk',
              lastRunAtDisplay: '20 Nov 2026',
              lastRunById: 'P-000004',
              lastRunByName: 'Catrin Williams',
              submittedAtDisplay: '20 Nov 2026',
              submittedById: 'P-000004',
              submittedByName: 'Catrin Williams',
              approvedAtDisplay: null,
              approvedById: null,
              approvedByName: null,
              parties: [],
              matches: [],
              comments: [],
              runs: [],
            },
          },
          { byId: 'P-000004', saveMode: 'submit_referred' },
        );
        expect(firstReferral.errors).toBeUndefined();
        referredMatterId = firstReferral.matter!.id;

        const tasksAfterFirstRef = await taskRepo.listAllTasksUnfiltered(ctx);
        const reviewTask = tasksAfterFirstRef.find(
          (t) =>
            t.linkedRecords.some(
              (r) => r.recordType === 'matter' && r.recordId === referredMatterId,
            ) && t.title.startsWith('Conflict review'),
        )!;
        expect(reviewTask).toBeDefined();
        expect(reviewTask.autoTrigger).toBe('conflict_check_review');
        riskReviewTaskId = reviewTask.id;

        // Also create an ordinary manual task with task_type.conflict_check & autoTrigger: null
        const manualRes = await saveTaskRecord(
          {
            title: 'Verify client source of funds note',
            description: 'Manual compliance follow-up task',
            taskTypeId: 'task_type.conflict_check',
            dueAt: '2026-12-01',
            assignedPersonId: 'P-000004',
            linkedRecords: [{ recordType: 'matter', recordId: referredMatterId }],
            autoTrigger: null,
          },
          'P-000004',
        );
        expect(manualRes.error).toBeUndefined();
        manualTaskId = manualRes.task!.id;

        // 2. Saving as draft on referred matter must NOT hijack Risk review task OR manual task
        const draftAfterRef = await saveMatterRecord(
          {
            ...firstReferral.matter!,
            title: 'R600 Referred Matter Draft Note',
          },
          { id: referredMatterId, byId: 'P-000004', saveMode: 'draft' },
        );
        expect(draftAfterRef.errors).toBeUndefined();

        const reviewAfterDraft = await taskRepo.getTaskById(ctx, riskReviewTaskId, {
          includeRestricted: true,
        });
        expect(reviewAfterDraft?.title).toBe(reviewTask.title);
        expect(reviewAfterDraft?.autoTrigger).toBe('conflict_check_review');
        expect(reviewAfterDraft?.status).toBe('To do');

        const manualAfterDraft = await taskRepo.getTaskById(ctx, manualTaskId, {
          includeRestricted: true,
        });
        expect(manualAfterDraft?.title).toBe('Verify client source of funds note');
        expect(manualAfterDraft?.autoTrigger ?? null).toBeNull();
        expect(manualAfterDraft?.status).toBe('To do');

        // 3. Re-referring updates existing Risk review task instead of marking it Done or duplicating
        const secondReferral = await saveMatterRecord(
          {
            ...draftAfterRef.matter!,
            conflictCheckRecord: {
              ...firstReferral.matter!.conflictCheckRecord!,
              reviewerMessage: 'Updated referral note for Risk',
            },
          },
          { id: referredMatterId, byId: 'P-000004', saveMode: 'submit_referred' },
        );
        expect(secondReferral.errors).toBeUndefined();

        const tasksAfterSecondRef = await taskRepo.listAllTasksUnfiltered(ctx);
        const reviewTasksAfterSecond = tasksAfterSecondRef.filter(
          (t) =>
            t.linkedRecords.some(
              (r) => r.recordType === 'matter' && r.recordId === referredMatterId,
            ) && t.autoTrigger === 'conflict_check_review',
        );
        expect(reviewTasksAfterSecond).toHaveLength(1);
        expect(reviewTasksAfterSecond[0]!.id).toBe(riskReviewTaskId);
        expect(reviewTasksAfterSecond[0]!.status).toBe('To do');
        expect(reviewTasksAfterSecond[0]!.description).toContain('Updated referral note');
      });

      // 4. Risk & Compliance approving conflict check completes the Risk review task (manual stays open)
      await runAsTestActor('P-000003', async () => {
        const approveRes = await updateMatterConflictRecord(
          referredMatterId,
          {
            status: 'Approved',
            outcomeLabel: 'Approved by Risk & Compliance',
            declarationConfirmed: true,
            reviewerMessage: 'Approved with note',
            lastRunAtDisplay: '20 Nov 2026',
            lastRunById: 'P-000004',
            lastRunByName: 'Catrin Williams',
            submittedAtDisplay: '20 Nov 2026',
            submittedById: 'P-000004',
            submittedByName: 'Catrin Williams',
            approvedAtDisplay: '20 Nov 2026',
            approvedById: 'P-000003',
            approvedByName: 'Bethan Rees',
            parties: [],
            matches: [],
            comments: [],
            runs: [],
          },
          'P-000003',
        );
        expect(approveRes.errors).toBeUndefined();

        const reviewAfterApprove = await taskRepo.getTaskById(ctx, riskReviewTaskId, {
          includeRestricted: true,
        });
        expect(reviewAfterApprove?.status).toBe('Done');
        expect(reviewAfterApprove?.completedById).toBe('P-000003');

        const manualAfterApprove = await taskRepo.getTaskById(ctx, manualTaskId, {
          includeRestricted: true,
        });
        expect(manualAfterApprove?.status).toBe('To do');
      });

      // 5. R616: stale draft conflictCheckDate is cleared on draft save and overwritten on submit
      await runAsTestActor('P-000004', async () => {
        const seedDraft = await saveMatterRecord(
          {
            ...matterTemplate,
            matterNumber: 'DRAFT',
            title: 'R616 Stale Draft Date',
          },
          { byId: 'P-000004', saveMode: 'draft' },
        );
        const staleId = seedDraft.matter!.id;
        const updatedStaleDraft = await matterRepo.updateMatter(
          ctx,
          {
            ...seedDraft.matter!,
            conflictCheckDate: '2001-01-01',
          },
          seedDraft.matter!.rowVersion ?? 1,
        );

        const resavedDraft = await saveMatterRecord(
          {
            ...updatedStaleDraft,
            title: 'R616 Stale Draft Date Updated',
          },
          { id: staleId, byId: 'P-000004', saveMode: 'draft' },
        );
        expect(resavedDraft.errors).toBeUndefined();
        expect(resavedDraft.matter?.conflictCheckDate).toBeNull();

        const updatedPreSubmitDraft = await matterRepo.updateMatter(
          ctx,
          {
            ...resavedDraft.matter!,
            conflictCheckDate: '2001-01-01',
          },
          resavedDraft.matter!.rowVersion ?? 1,
        );
        const submittedCleared = await saveMatterRecord(
          {
            ...updatedPreSubmitDraft,
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            conflictCheckRecord: {
              status: 'Cleared' as const,
              outcomeLabel: 'Cleared by fee earner' as const,
              declarationConfirmed: true,
              reviewerMessage: '',
              lastRunAtDisplay: '20 Nov 2026',
              lastRunById: 'P-000004',
              lastRunByName: 'Catrin Williams',
              submittedAtDisplay: '20 Nov 2026',
              submittedById: 'P-000004',
              submittedByName: 'Catrin Williams',
              approvedAtDisplay: null,
              approvedById: null,
              approvedByName: null,
              parties: [],
              matches: [],
              comments: [],
              runs: [],
            },
          },
          { id: staleId, byId: 'P-000004', saveMode: 'submit_cleared' },
        );
        expect(submittedCleared.errors).toBeUndefined();
        expect(submittedCleared.matter?.conflictCheckDate).not.toBe('2001-01-01');
        expect(submittedCleared.matter?.conflictCheckDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      });
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R621 & R633: re-referral preserves an eligible manually reassigned Risk reviewer and pre-upgrade Referred review task, and inactive systemKey choices fail with clean domain errors instead of TypeError', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testTenantCtx('P-000004');
    const taskRepo = getTaskWorkflowRepository();
    const catRepo = getCatalogueRepository();
    const seed = loadCommittedSeedStore();
    const baseMatter = seed.matters.find((m) => m.id === 'M-000004')!;
    const {
      id: _id,
      openedAt: _opened,
      conflictCheckDate: _ccDate,
      matterStatusId: _msId,
      recordStatusId: _rsId,
      engagementLetterStatus: _els,
      engagementLetterSignedAt: _elsa,
      ...matterTemplate
    } = baseMatter;
    void _id;
    void _opened;
    void _ccDate;
    void _msId;
    void _rsId;
    void _els;
    void _elsa;

    try {
      await runAsTestActor('P-000004', async () => {
        // 1. R633: Re-referral preserves an eligible manually reassigned Risk reviewer
        const firstRef = await saveMatterRecord(
          {
            ...matterTemplate,
            matterNumber: 'DRAFT',
            title: 'R633 Reassigned Reviewer Preservation',
            agreedFeeCapGbp: 5000,
            feeEstimateGbp: 5000,
            conflictCheckRecord: {
              status: 'Referred' as const,
              outcomeLabel: 'Referred to risk for review' as const,
              declarationConfirmed: false,
              reviewerMessage: 'First submission',
              lastRunAtDisplay: '20 Nov 2026',
              lastRunById: 'P-000004',
              lastRunByName: 'Catrin Williams',
              submittedAtDisplay: '20 Nov 2026',
              submittedById: 'P-000004',
              submittedByName: 'Catrin Williams',
              approvedAtDisplay: null,
              approvedById: null,
              approvedByName: null,
              parties: [],
              matches: [],
              comments: [],
              runs: [],
            },
          },
          { byId: 'P-000004', saveMode: 'submit_referred' },
        );
        expect(firstRef.errors).toBeUndefined();
        const refMatterId = firstRef.matter!.id;

        const reviewTask = (await taskRepo.listAllTasksUnfiltered(ctx)).find(
          (t) =>
            t.linkedRecords.some(
              (r) => r.recordType === 'matter' && r.recordId === refMatterId,
            ) && t.autoTrigger === 'conflict_check_review',
        )!;
        expect(reviewTask).toBeDefined();
        const initialAssignee = reviewTask.assignedPersonId;
        // Reassign manually to another eligible Risk team member / risk:view holder and rename away from default title (R621 + R633)
        const altReviewerId = initialAssignee === 'P-000001' ? 'P-000003' : 'P-000001';
        await taskRepo.putTask(ctx, {
          ...reviewTask,
          title: 'Legacy Pre-0021 Review Title',
          assignedPersonId: altReviewerId,
        });

        const secondRef = await saveMatterRecord(
          {
            ...firstRef.matter!,
            conflictCheckRecord: {
              ...firstRef.matter!.conflictCheckRecord!,
              reviewerMessage: 'Second submission after reassignment',
            },
          },
          { id: refMatterId, byId: 'P-000004', saveMode: 'submit_referred' },
        );
        expect(secondRef.errors).toBeUndefined();
        const allReviewAfterSecond = (await taskRepo.listAllTasksUnfiltered(ctx)).filter(
          (t) =>
            t.linkedRecords.some(
              (r) => r.recordType === 'matter' && r.recordId === refMatterId,
            ) && t.autoTrigger === 'conflict_check_review',
        );
        expect(allReviewAfterSecond).toHaveLength(1);
        expect(allReviewAfterSecond[0]!.id).toBe(reviewTask.id);
        expect(allReviewAfterSecond[0]!.assignedPersonId).toBe(altReviewerId);

        // Approval closes the single backfilled/preserved conflict_check_review task
        await runAsTestActor('P-000003', async () => {
          const approveRes = await updateMatterConflictRecord(
            refMatterId,
            {
              ...firstRef.matter!.conflictCheckRecord!,
              status: 'Approved',
              outcomeLabel: 'Approved by Risk & Compliance',
              declarationConfirmed: true,
              approvedAtDisplay: '21 Nov 2026',
              approvedById: 'P-000003',
              approvedByName: 'Bethan Rees',
            },
            'P-000003',
          );
          expect(approveRes.errors).toBeUndefined();
        });
        const reviewAfterApprove = await taskRepo.getTaskById(ctx, reviewTask.id, {
          includeRestricted: true,
        });
        expect(reviewAfterApprove?.status).toBe('Done');

        // 2. R633: Deactivating required duplicate_status / person_record_status systemKeys returns clean errors, not TypeError
        const valuesBefore = await catRepo.listAllChoiceValues<{
          id: string;
          listKey: string;
          label: string;
          systemKey?: string;
          sortOrder: number;
          active: boolean;
        }>(ctx);
        await catRepo.putChoiceValues(
          ctx,
          valuesBefore.map((v) =>
            v.listKey === 'duplicate_status' && v.systemKey === 'none'
              ? { ...v, active: false }
              : v,
          ),
        );

        const personNoDupNone = await savePersonRecord(
          {
            firstName: 'Clean',
            surname: 'ErrorCheck',
            emails: [],
          },
          { byId: 'P-000004' },
        );
        expect(personNoDupNone.errors).toBeDefined();

        const orgNoDupNone = await saveOrganisationRecord(
          {
            legalName: 'Clean Error Check Ltd',
          },
          { byId: 'P-000004' },
        );
        expect(orgNoDupNone.errors).toBeDefined();

        const matterNoDupNone = await saveMatterRecord(
          {
            ...matterTemplate,
            matterNumber: 'DRAFT',
            title: 'Missing duplicate_status.none clean error',
          },
          { byId: 'P-000004', saveMode: 'draft' },
        );
        expect(matterNoDupNone.matter).toBeNull();
        expect(matterNoDupNone.errors).toBeDefined();

        // Re-enable duplicate_status.none briefly to create two external contacts, then deactivate again
        await catRepo.putChoiceValues(ctx, valuesBefore);
        const contactOne = (
          await savePersonRecord(
            { firstName: 'ExtOne', surname: 'Alpha', emails: [] },
            { byId: 'P-000004' },
          )
        ).person!;
        const contactTwo = (
          await savePersonRecord(
            { firstName: 'ExtTwo', surname: 'Beta', emails: [] },
            { byId: 'P-000004' },
          )
        ).person!;

        await catRepo.putChoiceValues(
          ctx,
          valuesBefore.map((v) =>
            v.listKey === 'duplicate_status' && v.systemKey === 'none'
              ? { ...v, active: false }
              : v,
          ),
        );

        await expect(
          dismissDuplicateMatch('person', contactOne.id, contactTwo.id, 'P-000004'),
        ).rejects.toMatchObject({
          message: expect.stringMatching(/CHOICE_VALUE_NOT_CONFIGURED/),
        });

        await expect(
          executeMerge('person', contactOne.id, contactTwo.id, 'P-000004'),
        ).rejects.toMatchObject({
          message: expect.stringMatching(/CHOICE_VALUE_NOT_CONFIGURED/),
        });
      });
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('R591: saveKeyDatesConfigRecord and deleteMatterRateOverrideRecord read current state inside their write transactions for merge and audit before-snapshots', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testTenantCtx('P-000004', {
      roles: ['admin'],
      mfaVerified: true,
    });
    const seed = loadCommittedSeedStore();
    const kdRepo = getKeyDateRepository();
    const rateRepo = getRateOverrideRepository();
    const origKdWithTx = kdRepo.withTenantTransaction.bind(kdRepo);
    const origRateWithTx = rateRepo.withTenantTransaction.bind(rateRepo);

    try {
      // 1. saveKeyDatesConfigRecord: simulate concurrent putKeyDatesTenantConfig before TX enters
      const baseKdConfig = await getKeyDatesConfig({ ctx, userId: 'P-000004' });
      const seedRuleSet = baseKdConfig.limitationRuleSets?.[0];
      expect(seedRuleSet).toBeDefined();

      const initialConfig = {
        ...baseKdConfig,
        limitationRuleSets: [
          {
            ...seedRuleSet!,
            reviewStatus: 'reviewed' as const,
            reviewedBy: 'P-000001',
            reviewedOn: '2026-11-10',
          },
          ...(baseKdConfig.limitationRuleSets?.slice(1) ?? []),
        ],
      };
      await kdRepo.putKeyDatesTenantConfig(
        ctx,
        initialConfig as Parameters<typeof kdRepo.putKeyDatesTenantConfig>[1],
        'P-000001',
      );

      const concurrentConfig = {
        ...baseKdConfig,
        limitationRuleSets: [
          {
            ...seedRuleSet!,
            reviewStatus: 'reviewed' as const,
            reviewedBy: 'P-000002',
            reviewedOn: '2026-11-18',
          },
          ...(baseKdConfig.limitationRuleSets?.slice(1) ?? []),
        ],
      };

      const kdAuditMark = await markAuditPosition();
      let injectedKdRace = false;
      kdRepo.withTenantTransaction = (async (
        txCtx: Parameters<typeof origKdWithTx>[0],
        fn: Parameters<typeof origKdWithTx>[1],
        opts?: Parameters<typeof origKdWithTx>[2],
      ) => {
        if (!injectedKdRace) {
          injectedKdRace = true;
          kdRepo.withTenantTransaction = origKdWithTx;
          await origKdWithTx(ctx, async () => {
            await kdRepo.putKeyDatesTenantConfig(
              ctx,
              concurrentConfig as Parameters<typeof kdRepo.putKeyDatesTenantConfig>[1],
              'P-000002',
            );
          });
        }
        return origKdWithTx(txCtx, fn, opts);
      }) as typeof kdRepo.withTenantTransaction;

      const cfgSaveRes = await runAsTestActor(
        'P-000004',
        () =>
          saveKeyDatesConfigRecord(
            {
              ...baseKdConfig,
              limitationRuleSets: [
                {
                  ...seedRuleSet!,
                  reviewStatus: 'reviewed',
                },
                ...(baseKdConfig.limitationRuleSets?.slice(1) ?? []),
              ],
            },
            'R591 config merge & before-snapshot test',
            'P-000004',
            { mfaVerified: true },
          ),
        { roles: ['admin'], mfaVerified: true },
      );
      expect(cfgSaveRes.ok).toBe(true);
      expect(injectedKdRace).toBe(true);
      expect(cfgSaveRes.config?.limitationRuleSets?.[0]?.reviewedBy).toBe(
        'P-000002',
      );

      const kdAudits = await auditEntriesSince(kdAuditMark);
      const cfgAudit = kdAudits.find(
        (a) =>
          a.recordId === 'FIRM-KEY-DATES-CONFIG' &&
          a.action === 'keydate-config-change',
      );
      expect(cfgAudit).toBeDefined();
      const beforeSnap = (
        cfgAudit!.snapshot as {
          before?: { limitationRuleSets?: Array<{ reviewedBy?: string }> };
        }
      )?.before;
      expect(beforeSnap?.limitationRuleSets?.[0]?.reviewedBy).toBe('P-000002');

      // 2. deleteMatterRateOverrideRecord: simulate concurrent update to rate override before TX enters
      const targetMatter = seed.matters.find((m) => !m.isStaffMatter)!;
      const createdRate = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRateOverrideRecord(
            {
              matterId: targetMatter.id,
              gradeKey: 'partner',
              rateGbp: 250,
              effectiveFrom: '2026-01-01',
              notes: 'R591 initial override',
            },
            'P-000001',
          ),
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );
      expect(createdRate.override?.rateMinorUnits).toBe(25000);
      const overrideId = createdRate.override!.id;

      const rateAuditMark = await markAuditPosition();
      let injectedRateRace = false;
      rateRepo.withTenantTransaction = (async (
        txCtx: Parameters<typeof origRateWithTx>[0],
        fn: Parameters<typeof origRateWithTx>[1],
        opts?: Parameters<typeof origRateWithTx>[2],
      ) => {
        if (!injectedRateRace) {
          injectedRateRace = true;
          rateRepo.withTenantTransaction = origRateWithTx;
          await runAsTestActor(
            'P-000001',
            () =>
              saveMatterRateOverrideRecord(
                {
                  id: overrideId,
                  matterId: targetMatter.id,
                  gradeKey: 'partner',
                  rateGbp: 375,
                  effectiveFrom: '2026-01-01',
                  notes: 'R591 concurrent override update',
                },
                'P-000001',
              ),
            { roles: ['admin', 'managing_partner'], mfaVerified: true },
          );
        }
        return origRateWithTx(txCtx, fn, opts);
      }) as typeof rateRepo.withTenantTransaction;

      const deleteRes = await runAsTestActor(
        'P-000001',
        () => deleteMatterRateOverrideRecord(overrideId, 'P-000001'),
        { roles: ['admin', 'managing_partner'], mfaVerified: true },
      );
      expect(deleteRes.deleted).toBe(true);
      expect(injectedRateRace).toBe(true);

      const rateAudits = await auditEntriesSince(rateAuditMark);
      const delAudit = rateAudits.find(
        (a) =>
          a.recordType === 'matter_rate_override' &&
          a.recordId === overrideId &&
          a.action === 'rate-override-delete',
      );
      expect(delAudit).toBeDefined();
      expect(
        (delAudit!.snapshot as { rateMinorUnits?: number })?.rateMinorUnits,
      ).toBe(37500);
    } finally {
      kdRepo.withTenantTransaction = origKdWithTx;
      rateRepo.withTenantTransaction = origRateWithTx;
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('S1-04 (R777): isolates CDD register records and /api/evidence tokens across Tenant A and Tenant B, rejecting cross-tenant IDs and forged tenant claims while leaving Tenant A untouched', async () => {
    const { provisionPostgresClusterRolesAndDatabases } = await import(
      '../src/tenancy/postgresAdminBootstrap'
    );
    const {
      TenantEvidenceArtifactRepository,
      TenantRegisterRepository,
    } = await import('@platform/core');
    const { importFirmStoreModulesToPostgres } = await import(
      '../../src/server/storePostgresImport'
    );
    const {
      completeClientCddRecord,
      getRegisterRecordDetailRecord,
      recordCddChecklistItemRecord,
      startOrLoadClientCddRecord,
    } = await import('../../src/server/services');
    const uploadRoute = await import('../../src/app/api/evidence/upload/route');
    const downloadRoute = await import('../../src/app/api/evidence/download/route');

    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: 'tenant-alpha', environment: 'test' },
        { tenantId: 'tenant-bravo', environment: 'test' },
      ],
    });
    const poolManager = new TenantPostgresPoolManager();
    const runner = new TenantMigrationRunner();
    const alphaRaw = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: 'tenant-alpha',
    };
    const bravoRaw = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: 'tenant-bravo',
    };
    const ctxAlpha = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Partner Alpha',
        email: 'partner@tenant-alpha.example',
        tenantId: 'tenant-alpha',
        roles: ['admin', 'partner', 'fee_earner', 'risk_compliance', 'legal_secretary'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'iso-s104-alpha',
    });
    const ctxBravo = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Partner Bravo',
        email: 'partner@tenant-bravo.example',
        tenantId: 'tenant-bravo',
        roles: ['admin', 'partner', 'fee_earner', 'risk_compliance', 'legal_secretary'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'iso-s104-bravo',
    });
    try {
      await runner.applyUp(ctxAlpha, CORE_TENANT_MIGRATIONS);
      await runner.applyUp(ctxBravo, CORE_TENANT_MIGRATIONS);
      const alphaCfg = loadAndValidateTenantConfig(alphaRaw, { tenantId: 'tenant-alpha', environment: 'test' }, 'test', 'multi_tenant');
      const bravoCfg = loadAndValidateTenantConfig(bravoRaw, { tenantId: 'tenant-bravo', environment: 'test' }, 'test', 'multi_tenant');
      await importFirmStoreModulesToPostgres({
        ctx: ctxAlpha,
        tenantConfig: alphaCfg,
        store: createSeedStore(new Date()),
        clearFirst: true,
      });
      await importFirmStoreModulesToPostgres({
        ctx: ctxBravo,
        tenantConfig: bravoCfg,
        store: createSeedStore(new Date()),
        clearFirst: true,
      });

      const regRepo = new TenantRegisterRepository({ poolManager });
      const evidenceRepo = new TenantEvidenceArtifactRepository({ poolManager });

      setActiveTenantConfigForTesting(alphaRaw, {
        authentication: { requireMfaForSignIn: false },
      });
      const alphaStart = await runAsTestActor(
        'P-000002',
        () =>
          startOrLoadClientCddRecord(
            { subjectType: 'organisation', subjectId: 'O-000004', createIfMissing: true },
            'P-000002',
            { tenantCtx: ctxAlpha },
          ),
        { tenantId: 'tenant-alpha', roles: ['fee_earner'], mfaVerified: false },
      );
      expect(alphaStart.ok).toBe(true);
      if (!alphaStart.ok || !alphaStart.summary.record) return;
      const alphaCddId = alphaStart.summary.record.id;
      const firstItemKey = alphaStart.summary.checklistItems[0]!.itemKey;

      const cleanPdf = new TextEncoder().encode('%PDF-1.4\n%Alpha Confidential');
      const form = new FormData();
      form.set('subjectType', 'organisation');
      form.set('subjectId', 'O-000004');
      form.set('file', new File([cleanPdf], 'alpha-cdd.pdf', { type: 'application/pdf' }));
      const tmp = new Response(form);
      const rawBytes = await tmp.arrayBuffer();
      setTestActorSession('P-000002', { tenantId: 'tenant-alpha', roles: ['fee_earner'], mfaVerified: false });
      const upRes = await runAsTestActor(
        'P-000002',
        () =>
          uploadRoute.POST(
            new Request('http://localhost/api/evidence/upload', {
              method: 'POST',
              headers: {
                'content-type': tmp.headers.get('content-type')!,
                'content-length': String(rawBytes.byteLength),
              },
              body: rawBytes,
            }),
          ),
        { tenantId: 'tenant-alpha', roles: ['fee_earner'], mfaVerified: false },
      );
      expect(upRes.status).toBe(200);
      const upJson = (await upRes.json()) as { downloadUrl: string };

      // Bravo actor cannot inspect, edit, or complete Alpha's CDD record ID, nor use Alpha's download token
      setActiveTenantConfigForTesting(bravoRaw, {
        authentication: { requireMfaForSignIn: false },
      });
      const crossDetail = await runAsTestActor(
        'P-000002',
        () =>
          getRegisterRecordDetailRecord(alphaCddId, 'P-000002', {
            tenantCtx: ctxBravo,
            tenantConfig: bravoCfg,
          }),
        { tenantId: 'tenant-bravo', roles: ['fee_earner'], mfaVerified: false },
      );
      expect(crossDetail).toMatchObject({ ok: false, code: 'NOT_FOUND' });

      const crossItem = await runAsTestActor(
        'P-000002',
        () =>
          recordCddChecklistItemRecord(
            { recordId: alphaCddId, itemKey: firstItemKey, status: 'recorded', note: 'Cross tenant tamper' },
            'P-000002',
            { tenantCtx: ctxBravo },
          ),
        { tenantId: 'tenant-bravo', roles: ['fee_earner'], mfaVerified: false },
      );
      expect(crossItem).toMatchObject({ ok: false, code: 'NOT_FOUND' });

      const crossComplete = await runAsTestActor(
        'P-000002',
        () =>
          completeClientCddRecord({ recordId: alphaCddId }, 'P-000002', {
            tenantCtx: ctxBravo,
            tenantConfig: bravoCfg,
          }),
        { tenantId: 'tenant-bravo', roles: ['fee_earner'], mfaVerified: false },
      );
      expect(crossComplete).toMatchObject({ ok: false, code: 'NOT_FOUND' });

      setTestActorSession('P-000002', { tenantId: 'tenant-bravo', roles: ['fee_earner'], mfaVerified: false });
      const crossDl = await runAsTestActor(
        'P-000002',
        () =>
          downloadRoute.GET(
            new Request(`http://localhost${upJson.downloadUrl}`, { method: 'GET' }),
          ),
        { tenantId: 'tenant-bravo', roles: ['fee_earner'], mfaVerified: false },
      );
      expect(crossDl.status).toBe(404);

      // Forged tenant claim (session claims tenant-bravo while active config is tenant-alpha)
      setActiveTenantConfigForTesting(alphaRaw, {
        authentication: { requireMfaForSignIn: false },
      });
      setTestActorSession('P-000002', { tenantId: 'tenant-bravo', roles: ['fee_earner'], mfaVerified: false });
      await expect(
        runAsTestActor(
          'P-000002',
          () =>
            downloadRoute.GET(
              new Request(`http://localhost${upJson.downloadUrl}`, { method: 'GET' }),
            ),
          { tenantId: 'tenant-bravo', roles: ['fee_earner'], mfaVerified: false },
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);

      // Verify Alpha rows remain untouched after all cross-tenant attempts
      const alphaAfter = await regRepo.getRegisterRecordById(ctxAlpha, alphaCddId, {
        canViewCdd: true,
      });
      expect(alphaAfter?.status).toBe('in_progress');
      const alphaAfterItems = (alphaAfter?.fieldValues.checklistItems ?? []) as Array<{
        itemKey: string;
        status: string;
      }>;
      expect(alphaAfterItems.find((i) => i.itemKey === firstItemKey)?.status).toBe('pending');
      const bravoArtifacts = await evidenceRepo.listArtifactsForSubject(ctxBravo, {
        subjectType: 'organisation',
        subjectId: 'O-000004',
      });
      expect(bravoArtifacts).toHaveLength(0);
    } finally {
      setTestActorSession(null);
      setActiveTenantConfigForTesting(null);
      await poolManager.closeAllPools();
    }
  }, 45_000);

  it('S1-05 (R777): isolates openProspectiveMatterAction, recordEngagementLetterSignedAction, revokeMatterOpeningOverrideAction, and high_risk_opening transitions across Tenant A and Tenant B', async () => {
    const { provisionPostgresClusterRolesAndDatabases } = await import(
      '../src/tenancy/postgresAdminBootstrap'
    );
    const { TenantMatterRepository, TenantRegisterRepository } = await import('@platform/core');
    const { importFirmStoreModulesToPostgres } = await import(
      '../../src/server/storePostgresImport'
    );
    const {
      openProspectiveMatterAction,
      recordEngagementLetterSignedAction,
      revokeMatterOpeningOverrideAction,
      transitionRegisterRecordAction,
    } = await import('../../src/app/actions');
    const { overrideMatterOpeningPreconditionRecord, saveMatterRecord } = await import(
      '../../src/server/services'
    );

    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: 'tenant-alpha', environment: 'test' },
        { tenantId: 'tenant-bravo', environment: 'test' },
      ],
    });
    const poolManager = new TenantPostgresPoolManager();
    const runner = new TenantMigrationRunner();
    const alphaRaw = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: 'tenant-alpha',
    };
    const bravoRaw = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: 'tenant-bravo',
    };
    const ctxAlpha = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Partner Alpha',
        email: 'partner@tenant-alpha.example',
        tenantId: 'tenant-alpha',
        roles: ['partner', 'fee_earner', 'risk_compliance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'iso-s105-alpha',
    });
    const ctxBravo = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Partner Bravo',
        email: 'partner@tenant-bravo.example',
        tenantId: 'tenant-bravo',
        roles: ['partner', 'fee_earner', 'risk_compliance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'iso-s105-bravo',
    });

    try {
      await runner.applyUp(ctxAlpha, CORE_TENANT_MIGRATIONS);
      await runner.applyUp(ctxBravo, CORE_TENANT_MIGRATIONS);
      const alphaCfg = loadAndValidateTenantConfig(alphaRaw, { tenantId: 'tenant-alpha', environment: 'test' }, 'test', 'multi_tenant');
      const bravoCfg = loadAndValidateTenantConfig(bravoRaw, { tenantId: 'tenant-bravo', environment: 'test' }, 'test', 'multi_tenant');
      await importFirmStoreModulesToPostgres({
        ctx: ctxAlpha,
        tenantConfig: alphaCfg,
        store: createSeedStore(new Date()),
        clearFirst: true,
      });
      await importFirmStoreModulesToPostgres({
        ctx: ctxBravo,
        tenantConfig: bravoCfg,
        store: createSeedStore(new Date()),
        clearFirst: true,
      });

      const matterRepo = new TenantMatterRepository({ poolManager });
      const regRepo = new TenantRegisterRepository({ poolManager });

      // Seed prospective High-Risk litigation matters & override inside Tenant Alpha ONLY
      setActiveTenantConfigForTesting(alphaRaw, {
        authentication: { requireMfaForSignIn: false },
      });
      setTestActorSession('P-000002', { tenantId: 'tenant-alpha', roles: ['fee_earner'], mfaVerified: true });
      const alphaSaveA = await runAsTestActor(
        'P-000002',
        () =>
          saveMatterRecord(
            {
              title: 'Alpha Prospective Gate Matter 1',
              clientId: 'O-000001',
              practiceAreaId: 'work_type.dispute_resolution',
              workTypeSubcategoryId: 'work_type.dispute_resolution_pre_action_correspondence',
              matterTypeId: 'matter_type.contentious',
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000002',
              teamMemberIds: ['P-000001', 'P-000002'],
              conflictCheckRecord: {
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
                declarationConfirmed: true,
                reviewerMessage: '',
                lastRunAtDisplay: '25 Nov 2026',
                lastRunById: 'P-000002',
                lastRunByName: 'Dafydd Evans',
                submittedAtDisplay: '25 Nov 2026',
                submittedByName: 'Dafydd Evans',
                parties: [],
                matches: [],
                runs: [],
                comments: [],
              },
              riskAssessment: {
                answers: { highRiskJurisdictionLink: 'Yes' },
                followUps: { highRiskJurisdictionLink: 'Simulated high risk for S1-05 isolation test.' },
              },
            },
            { byId: 'P-000002', saveMode: 'submit_cleared' },
          ),
        { tenantId: 'tenant-alpha', roles: ['fee_earner'], mfaVerified: true },
      );
      expect(alphaSaveA.matter).not.toBeNull();
      const alphaMatterId = alphaSaveA.matter!.id;

      // Second matter in Alpha to verify cross-matter override ID rejection
      const alphaSaveB = await runAsTestActor(
        'P-000002',
        () =>
          saveMatterRecord(
            {
              title: 'Alpha Prospective Gate Matter 2',
              clientId: 'O-000001',
              practiceAreaId: 'work_type.dispute_resolution',
              workTypeSubcategoryId: 'work_type.dispute_resolution_pre_action_correspondence',
              matterTypeId: 'matter_type.contentious',
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000002',
              teamMemberIds: ['P-000001', 'P-000002'],
              conflictCheckRecord: {
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
                declarationConfirmed: true,
                reviewerMessage: '',
                lastRunAtDisplay: '25 Nov 2026',
                lastRunById: 'P-000002',
                lastRunByName: 'Dafydd Evans',
                submittedAtDisplay: '25 Nov 2026',
                submittedByName: 'Dafydd Evans',
                parties: [],
                matches: [],
                runs: [],
                comments: [],
              },
              riskAssessment: { answers: {} },
            },
            { byId: 'P-000002', saveMode: 'submit_cleared' },
          ),
        { tenantId: 'tenant-alpha', roles: ['fee_earner'], mfaVerified: true },
      );
      expect(alphaSaveB.matter).not.toBeNull();
      const alphaOtherMatterId = alphaSaveB.matter!.id;

      setTestActorSession('P-000001', { tenantId: 'tenant-alpha', roles: ['partner'], mfaVerified: true });
      const alphaOvr = await runAsTestActor(
        'P-000001',
        () =>
          overrideMatterOpeningPreconditionRecord(
            {
              matterId: alphaMatterId,
              preconditionKey: 'engagement_signed',
              reason: 'Alpha urgent partner override',
            },
            'P-000001',
            { tenantCtx: ctxAlpha, tenantConfig: alphaCfg },
          ),
        { tenantId: 'tenant-alpha', roles: ['partner'], mfaVerified: true },
      );
      expect(alphaOvr.ok).toBe(true);
      if (!alphaOvr.ok) return;
      const alphaOvrId = alphaOvr.override.id;

      const alphaHroRows = await regRepo.listVisibleRegisterRecords(ctxAlpha, 'P-000001', {
        includeRestricted: true,
        registerTypeKey: 'high_risk_opening',
        matterId: alphaMatterId,
      });
      expect(alphaHroRows).toHaveLength(1);
      const alphaHroId = alphaHroRows[0]!.id;

      // Within Alpha: passing alphaOvrId with alphaOtherMatterId must NOT revoke alphaOvrId!
      const crossMatterRevoke = await runAsTestActor(
        'P-000001',
        () =>
          revokeMatterOpeningOverrideAction({
            matterId: alphaOtherMatterId,
            overrideId: alphaOvrId,
            reason: 'Cross-matter override revoke tamper attempt',
          }),
        { tenantId: 'tenant-alpha', roles: ['partner'], mfaVerified: true },
      );
      expect(crossMatterRevoke).toMatchObject({ ok: false, code: 'NOT_FOUND' });

      // Bravo actor cannot open, record engagement, revoke override, or approve Alpha's HRO record
      setActiveTenantConfigForTesting(bravoRaw, {
        authentication: { requireMfaForSignIn: false },
      });
      setTestActorSession('P-000001', { tenantId: 'tenant-bravo', roles: ['partner'], mfaVerified: true });
      const bravoOpen = await runAsTestActor(
        'P-000001',
        () => openProspectiveMatterAction(alphaMatterId),
        { tenantId: 'tenant-bravo', roles: ['partner'], mfaVerified: true },
      );
      expect(bravoOpen).toMatchObject({ ok: false, code: 'FORBIDDEN' });

      const bravoEng = await runAsTestActor(
        'P-000001',
        () =>
          recordEngagementLetterSignedAction({
            matterId: alphaMatterId,
            evidenceArtifactId: 'EVD-CROSS-TENANT',
            note: 'Cross tenant tamper',
          }),
        { tenantId: 'tenant-bravo', roles: ['partner'], mfaVerified: true },
      );
      expect(bravoEng).toMatchObject({ ok: false, code: 'FORBIDDEN' });

      const bravoRevoke = await runAsTestActor(
        'P-000001',
        () =>
          revokeMatterOpeningOverrideAction({
            matterId: alphaMatterId,
            overrideId: alphaOvrId,
            reason: 'Cross tenant revoke override attempt',
          }),
        { tenantId: 'tenant-bravo', roles: ['partner'], mfaVerified: true },
      );
      expect(bravoRevoke).toMatchObject({ ok: false, code: 'FORBIDDEN' });

      const bravoHro = await runAsTestActor(
        'P-000001',
        () =>
          transitionRegisterRecordAction({
            recordId: alphaHroId,
            transitionKey: 'partner_approve',
            comment: 'Cross tenant HRO approve',
          }),
        { tenantId: 'tenant-bravo', roles: ['partner'], mfaVerified: true },
      );
      expect(bravoHro).toMatchObject({ ok: false, code: 'NOT_FOUND' });

      // Forged tenant claim while active config is Alpha
      setActiveTenantConfigForTesting(alphaRaw, {
        authentication: { requireMfaForSignIn: false },
      });
      setTestActorSession('P-000001', { tenantId: 'tenant-bravo', roles: ['partner'], mfaVerified: true });
      await expect(
        runAsTestActor(
          'P-000001',
          () => openProspectiveMatterAction(alphaMatterId),
          { tenantId: 'tenant-bravo', roles: ['partner'], mfaVerified: true },
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);

      // Alpha rows remain untouched
      const alphaAfterMatter = await matterRepo.getMatterById<Matter>(ctxAlpha, alphaMatterId, {
        includeRestricted: true,
      });
      expect(alphaAfterMatter?.matterStatusId).toBe('matter_status.prospective_enquiry');
      expect(alphaAfterMatter?.engagementLetterSignedAt).toBeFalsy();
      const alphaActiveOvrs = await matterRepo.listOpeningGateOverridesForMatter(
        ctxAlpha,
        alphaMatterId,
        { activeOnly: true },
      );
      expect(alphaActiveOvrs).toHaveLength(1);
      const alphaAfterHro = await regRepo.getRegisterRecordById(ctxAlpha, alphaHroId, {
        includeRestricted: true,
      });
      expect(alphaAfterHro?.status).toBe('pending_partner');
    } finally {
      setTestActorSession(null);
      setActiveTenantConfigForTesting(null);
      await poolManager.closeAllPools();
    }
  }, 45_000);

  it('R814: listVisibleMattersPageWithCount omits hard-coded matter_status.active fallback when activeStatusIds is empty and isolates custom status filters across tenants', async () => {
    const { provisionPostgresClusterRolesAndDatabases } = await import(
      '../src/tenancy/postgresAdminBootstrap'
    );
    const { TenantMatterRepository } = await import('@platform/core');
    const { importFirmStoreModulesToPostgres } = await import(
      '../../src/server/storePostgresImport'
    );
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: 'tenant-alpha', environment: 'test' },
        { tenantId: 'tenant-bravo', environment: 'test' },
      ],
    });
    const poolManager = new TenantPostgresPoolManager();
    const runner = new TenantMigrationRunner();
    const alphaRaw = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: 'tenant-alpha',
    };
    const bravoRaw = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: 'tenant-bravo',
    };
    const ctxAlpha = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Partner Alpha',
        email: 'partner@tenant-alpha.example',
        tenantId: 'tenant-alpha',
        roles: ['partner', 'fee_earner', 'risk_compliance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'iso-r814-alpha',
    });
    const ctxBravo = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        name: 'Partner Bravo',
        email: 'partner@tenant-bravo.example',
        tenantId: 'tenant-bravo',
        roles: ['partner', 'fee_earner', 'risk_compliance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'iso-r814-bravo',
    });

    try {
      await runner.applyUp(ctxAlpha, CORE_TENANT_MIGRATIONS);
      await runner.applyUp(ctxBravo, CORE_TENANT_MIGRATIONS);
      const alphaCfg = loadAndValidateTenantConfig(
        alphaRaw,
        { tenantId: 'tenant-alpha', environment: 'test' },
        'test',
        'multi_tenant',
      );
      const bravoCfg = loadAndValidateTenantConfig(
        bravoRaw,
        { tenantId: 'tenant-bravo', environment: 'test' },
        'test',
        'multi_tenant',
      );
      const alphaStore = createSeedStore(new Date());
      const bravoStore = createSeedStore(new Date());
      await importFirmStoreModulesToPostgres({
        ctx: ctxAlpha,
        tenantConfig: alphaCfg,
        store: alphaStore,
        clearFirst: true,
      });
      await importFirmStoreModulesToPostgres({
        ctx: ctxBravo,
        tenantConfig: bravoCfg,
        store: bravoStore,
        clearFirst: true,
      });

      const matterRepo = new TenantMatterRepository({ poolManager });
      const baseMatter = alphaStore.matters[0]!;
      const makeTestMatter = (
        id: string,
        title: string,
        statusId: string,
        amlStatus: string,
        openedViaGate: boolean,
      ): Matter => ({
        ...structuredClone(baseMatter),
        id,
        matterNumber: id,
        title,
        matterStatusId: statusId,
        recordStatusId: statusId,
        amlStatus,
        isStaffMatter: false,
        hasEthicalWall: false,
        restrictedAccessUserIds: [],
        fieldValues: {
          ...(baseMatter.fieldValues ?? {}),
          matterOpeningGate: {
            allowProceed: openedViaGate,
            estimatedFeeGbp: 5000,
            checkedAt: '2026-11-26T00:00:00.000Z',
            openedViaGate,
          },
        },
      });

      // Seed custom-status + legacy seed-status matters in Alpha and Bravo
      await matterRepo.putMatter(
        ctxAlpha,
        makeTestMatter(
          'M-R814-ALPHA-CMI',
          'Alpha Custom CMI Incomplete',
          'custom_status.cmi_incomplete',
          'CMI incomplete',
          false,
        ),
      );
      await matterRepo.putMatter(
        ctxAlpha,
        makeTestMatter(
          'M-R814-ALPHA-CUST-ACT',
          'Alpha Custom Active Legacy CMI',
          'custom_status.active',
          'Pending',
          false,
        ),
      );
      await matterRepo.putMatter(
        ctxAlpha,
        makeTestMatter(
          'M-R814-ALPHA-SEED-ACT',
          'Alpha Seed Active Legacy CMI (Must Not Match Empty activeStatusIds)',
          'matter_status.active',
          'Pending',
          false,
        ),
      );
      await matterRepo.putMatter(
        ctxAlpha,
        makeTestMatter(
          'M-R814-ALPHA-GATE-ACT',
          'Alpha Custom Active Gate Opened (Must Not Match CMI Filter)',
          'custom_status.active',
          'Pending',
          true,
        ),
      );

      await matterRepo.putMatter(
        ctxBravo,
        makeTestMatter(
          'M-R814-BRAVO-CMI',
          'Bravo Custom CMI Incomplete',
          'custom_status.cmi_incomplete',
          'CMI incomplete',
          false,
        ),
      );
      await matterRepo.putMatter(
        ctxBravo,
        makeTestMatter(
          'M-R814-BRAVO-CUST-ACT',
          'Bravo Custom Active Legacy CMI',
          'custom_status.active',
          'Pending',
          false,
        ),
      );

      // 1. With activeStatusIds: [], ONLY exact status_id matches (no matter_status.active fallback!)
      const emptyActivePage = await matterRepo.listVisibleMattersPageWithCount<Matter>(
        ctxAlpha,
        {
          viewerId: 'P-000001',
          includeRestricted: true,
          statusId: 'custom_status.cmi_incomplete',
          cmiIncompleteStatusIds: ['custom_status.cmi_incomplete'],
          activeStatusIds: [],
          limit: 200,
        },
      );
      expect(emptyActivePage.items.map((m) => m.id)).toEqual(['M-R814-ALPHA-CMI']);
      expect(emptyActivePage.totalCount).toBe(1);

      // 2. With non-seed activeStatusIds, matches custom CMI + custom active legacy rows strictly within Alpha
      const customActivePage = await matterRepo.listVisibleMattersPageWithCount<Matter>(
        ctxAlpha,
        {
          viewerId: 'P-000001',
          includeRestricted: true,
          statusId: 'custom_status.cmi_incomplete',
          cmiIncompleteStatusIds: ['custom_status.cmi_incomplete'],
          activeStatusIds: ['custom_status.active'],
          limit: 200,
        },
      );
      expect(customActivePage.items.map((m) => m.id).sort()).toEqual([
        'M-R814-ALPHA-CMI',
        'M-R814-ALPHA-CUST-ACT',
      ]);
      expect(customActivePage.totalCount).toBe(2);

      // 3. Bravo query sees only Bravo rows and zero Alpha rows
      const bravoPage = await matterRepo.listVisibleMattersPageWithCount<Matter>(
        ctxBravo,
        {
          viewerId: 'P-000001',
          includeRestricted: true,
          statusId: 'custom_status.cmi_incomplete',
          cmiIncompleteStatusIds: ['custom_status.cmi_incomplete'],
          activeStatusIds: ['custom_status.active'],
          limit: 200,
        },
      );
      expect(bravoPage.items.map((m) => m.id).sort()).toEqual([
        'M-R814-BRAVO-CMI',
        'M-R814-BRAVO-CUST-ACT',
      ]);
      expect(bravoPage.totalCount).toBe(2);
    } finally {
      setTestActorSession(null);
      setActiveTenantConfigForTesting(null);
      await poolManager.closeAllPools();
    }
  }, 45_000);

  it('R1014 (ADR 0045): two-tenant requireMfaForSignIn enforces per-tenant policy (Tenant A on, Tenant B off) and refuses forged tenant claims', async () => {
    const {
      getEntraSession,
      setTestEntraSessionOverride,
      createSignedEntraSessionCookie,
      verifySignedEntraSessionCookie,
      createVerifiedSessionActorFromEntraSession,
    } = await import('../../src/server/entraAuth');

    const baseAlpha: Record<string, unknown> = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: 'tenant-alpha',
      displayName: 'Alpha Legal LLP',
      environment: 'test',
      authentication: { requireMfaForSignIn: true },
    };
    const baseBravo: Record<string, unknown> = {
      ...(notALawFirmBaseConfig as unknown as Record<string, unknown>),
      tenantId: 'tenant-bravo',
      displayName: 'Bravo Legal LLP',
      environment: 'test',
      authentication: { requireMfaForSignIn: false },
    };

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    const alphaNoMfa = {
      personId: 'P-000001',
      tenantId: 'tenant-alpha',
      oid: '00000000-0000-4000-8000-00000000a001',
      tid: '11111111-2222-3333-4444-555555555555',
      sub: 'P-000001',
      email: 'a@tenant-alpha.example',
      displayName: 'Alpha User',
      entraRoles: [],
      mappedRoles: ['fee_earner'],
      entraGroups: [],
      mfaVerified: false,
      amr: ['pwd'],
      authenticatedAt: nowIso,
      expiresAt,
    };
    const bravoNoMfa = {
      ...alphaNoMfa,
      tenantId: 'tenant-bravo',
      oid: '00000000-0000-4000-8000-00000000b001',
      email: 'b@tenant-bravo.example',
      displayName: 'Bravo User',
    };

    try {
      // Tenant A (requireMfaForSignIn: true) refuses non-MFA session
      setActiveTenantConfigForTesting(baseAlpha, {
        environment: 'test',
        authentication: { requireMfaForSignIn: true },
      });
      setTestEntraSessionOverride(alphaNoMfa);
      expect(await getEntraSession()).toBeNull();

      // Tenant A also refuses a forged Tenant B claim even when MFA is true
      const forgedBravoUnderAlpha = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({ ...bravoNoMfa, mfaVerified: true }),
      )!;
      expect(() =>
        resolveCurrentTenantContext(
          createVerifiedSessionActorFromEntraSession(forgedBravoUnderAlpha),
        ),
      ).toThrow(/TENANCY_FORGERY_DETECTED/);

      // Tenant B (requireMfaForSignIn: false) allows non-MFA session
      setActiveTenantConfigForTesting(baseBravo, {
        environment: 'test',
        authentication: { requireMfaForSignIn: false },
      });
      setTestEntraSessionOverride(bravoNoMfa);
      const acceptedBravo = await getEntraSession();
      expect(acceptedBravo?.tenantId).toBe('tenant-bravo');
      expect(acceptedBravo?.mfaVerified).toBe(false);

      // Tenant B refuses a forged Tenant A claim
      const forgedAlphaUnderBravo = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({ ...alphaNoMfa, mfaVerified: true }),
      )!;
      expect(() =>
        resolveCurrentTenantContext(
          createVerifiedSessionActorFromEntraSession(forgedAlphaUnderBravo),
        ),
      ).toThrow(/TENANCY_FORGERY_DETECTED/);
    } finally {
      setTestEntraSessionOverride(undefined);
      setActiveTenantConfigForTesting(null);
    }
  });
});
