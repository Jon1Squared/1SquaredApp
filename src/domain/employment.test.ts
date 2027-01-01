import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import {
  collectBarrierTargetKeysForRecords,
  createViewerBarrierContextInternal,
  toBarrierTargetKey,
} from '@platform/core';
import {
  applyEffectiveDatedEmploymentHistory,
  applyLeaverEffects,
  buildSensitiveSubmissionPayload,
  calculateHrRetentionDate,
  calculateProbationEndDate,
  computeStaffMatterStatus,
  createDefaultEmploymentRecord,
  emptyDiversityAnswers,
  filterEmployeesForMatterDepartment,
  findOpenMattersWherePersonIsParty,
  findRecordsOwnedByLeavers,
  formatEmployeeSelectorOptionLabel,
  getRightToWorkEvidenceOnFile,
  isFeeEarnerRoleType,
  isLeaverPerson,
  isSelectableInEmployeeDropdown,
  maskBankDetails,
  maskNationalInsuranceNumber,
  migrateEmployeesToEmploymentRecords,
  resolveNewMatterDepartmentDefaults,
  validateEmploymentRecord,
  validateNationalInsuranceNumber,
} from './employment';
import {
  canUserAccessMatter,
  filterEmploymentForUser,
  resolveEmployeePermissions,
} from '../server/rbacRuntime';
import {
  buildDefaultOrgStructure,
  mapLegacyEmployeeRoleToRoleType,
  resolveOrgDepartment,
} from './orgStructure';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import {
  getEmployeeDetailsForUser,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getMatterRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  listAuditEntriesForRecord,
  logEmployeeRestrictedAccess,
  reassignLeaverOwnedRecords,
  resetAllDemoData,
  saveMatterRecord,
  savePersonRecord,
} from '../server/services';
import {
  loadPeopleListPageData,
  loadPersonDetailPageData,
  loadShellContext,
} from '../server/pageLoaders';
import {
  createSignedEntraSessionCookie,
  verifySignedEntraSessionCookie,
} from '../server/entraAuth';
import { runWithActiveActorSession } from './rbac';
import { runAsTestActor } from '../server/testSupport/auditTestSupport';
import { testDataResetContext } from '../test/testTenantContexts';
import type { EmploymentRecord, Matter, Organisation, Person } from './types';

describe('Employee section, conversion paths, migration & permissions', () => {
  beforeAll(async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
  });
  afterAll(async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
  });

  describe('1. Validation & formatting rules', () => {
    it('validates UK National Insurance numbers and masks NI / bank details by default', () => {
      expect(validateNationalInsuranceNumber('JC 12 34 56 C')).toBe(true);
      expect(validateNationalInsuranceNumber('AB123456A')).toBe(true);
      // Invalid prefixes (GB, NK, TN, ZZ, D/F/I/Q/U/V letters)
      expect(validateNationalInsuranceNumber('GB123456A')).toBe(false);
      expect(validateNationalInsuranceNumber('ZZ123456A')).toBe(false);
      expect(validateNationalInsuranceNumber('DA123456A')).toBe(false);
      expect(validateNationalInsuranceNumber('12345')).toBe(false);

      expect(maskNationalInsuranceNumber('JC123456C')).toBe('••••••56C');
      const maskedBank = maskBankDetails('20-00-15', '12345678');
      expect(maskedBank.sortCode).toBe('••-••-15');
      expect(maskedBank.accountNumber).toBe('••••5678');
    });

    it('calculates probation end date and statutory 6-year HR retention date', () => {
      expect(calculateProbationEndDate('2026-01-15', 6)).toBe('2026-07-15');
      expect(calculateHrRetentionDate('2026-09-30', 6)).toBe('2032-09-30');
    });

    it('enforces mandatory DOB, job title, department, unique employee number, unique timekeeper code, line manager, and conditional role/contract fields', () => {
      const store = loadCommittedSeedStore();
      const existingEmpPerson = store.people.find((p) => p.employment)!;
      const existingEmpNumber = existingEmpPerson.employment!.employeeNumber;
      const existingTkCode =
        store.people.find((p) => p.employment?.feeEarner?.timekeeperCode)?.employment
          ?.feeEarner?.timekeeperCode ?? 'FE-001';

      const invalidEmployment: Partial<EmploymentRecord> = {
        engagementType: 'Employee',
        status: 'Pre-start',
        employeeNumber: existingEmpNumber, // duplicate!
        employingEntityId: 'LE-PV-LLP',
        jobTitle: '',
        gradeOrBand: 'Band 4',
        roleType: 'Fee earner',
        divisionId: 'DIV-LEGAL',
        departmentId: '',
        teamOrPracticeGroupId: null,
        officeId: 'OFF-CDF',
        costCentreId: 'CC-RE',
        profitCentreId: 'PC-RE',
        isTopOfHierarchy: false,
        lineManagerId: null,
        supervisingPartnerId: null,
        timesheetApproverId: null,
        holidayApproverId: null,
        onboardingBuddyId: null,
        effectiveFrom: '2026-04-01',
        effectiveTo: null,
        assignmentHistory: [],
        contract: {
          startDate: '',
          continuousServiceDate: '',
          contractType: 'Fixed term',
          fixedTermEndDate: null,
          fte: 1.0,
          workingPattern: 'Full-time',
          workingPatternNotes: '',
          workLocationArrangement: 'Hybrid',
          probationPeriodMonths: 6,
          probationEndDate: null,
          probationEndDateOverridden: false,
          probationOutcome: 'Pending',
          noticePeriod: '3 months',
          holidayEntitlementDays: 25,
          leavingDate: null,
          leavingReasonId: null,
          eligibleForRehire: 'Yes',
          keepAsContactOnLeave: true,
          hrRetentionUntil: null,
        },
        feeEarner: {
          timekeeperCode: existingTkCode, // duplicate!
          chargeOutRateGbp: 300,
          chargeOutRateEffectiveFrom: '2026-04-01',
          chargeOutRateHistory: [],
          chargeableHoursTarget: 1400,
          billingApprovalLimitGbp: 2500,
          sraNumber: '',
          practisingCertificateStatus: 'Current',
          practisingCertificateRenewalDate: null,
          admissionDate: null,
        },
        payroll: {
          externalPayrollReference: 'PAY-1',
          nationalInsuranceNumber: 'INVALID-NI',
          bankAccountName: 'Test',
          bankSortCode: '20-00-00',
          bankAccountNumber: '12345678',
          buildingSocietyRollNumber: '',
          starterDeclarationOrP45: 'P45 received',
          studentLoanPlan: 'None',
          pensionAutoEnrolmentStatus: 'Eligible jobholder — enrolled',
          pensionOptOutDate: null,
        },
      };

      const errors = validateEmploymentRecord(invalidEmployment, {
        personId: 'P-NEW-TEST',
        dateOfBirth: '',
        allPeople: store.people,
        orgStructure: store.orgStructure,
        requireContractStartDate: true,
      });

      expect(errors.dateOfBirth).toBeDefined();
      expect(errors.employeeNumber).toBeDefined();
      expect(errors.jobTitle).toBeDefined();
      expect(errors.departmentId).toBeDefined();
      expect(errors.lineManagerId).toBeDefined();
      expect(errors.startDate).toBeDefined();
      expect(errors.fixedTermEndDate).toBeDefined();
      expect(errors.timekeeperCode).toBeDefined();
      expect(errors.nationalInsuranceNumber).toBeDefined();
    });

    it('shows Fee earner details only when roleType is Fee earner, Trainee, or Partner/Member', () => {
      expect(isFeeEarnerRoleType('Fee earner')).toBe(true);
      expect(isFeeEarnerRoleType('Trainee')).toBe(true);
      expect(isFeeEarnerRoleType('Partner/Member')).toBe(true);
      expect(isFeeEarnerRoleType('Business services')).toBe(false);
      expect(isFeeEarnerRoleType('Apprentice')).toBe(false);
    });
  });

  describe('2. Organisation structure hierarchy & data migration', () => {
    it('maps legacy employee_role and department choice values into managed reference tables and reports unmapped values', () => {
      expect(mapLegacyEmployeeRoleToRoleType('employee_role.partner')).toMatchObject({
        roleType: 'Partner/Member',
        engagementType: 'LLP member',
      });
      expect(mapLegacyEmployeeRoleToRoleType('employee_role.trainee')).toMatchObject({
        roleType: 'Trainee',
        engagementType: 'Employee',
      });
      // R626: Bare display labels must not match — only employee_role.* IDs or ChoiceValue.systemKey
      expect(mapLegacyEmployeeRoleToRoleType('Partner')).toBeNull();
      expect(mapLegacyEmployeeRoleToRoleType('Solicitor')).toBeNull();
      expect(mapLegacyEmployeeRoleToRoleType('Senior Solicitor')).toBeNull();
      expect(mapLegacyEmployeeRoleToRoleType('Practice manager')).toBeNull();
      expect(
        mapLegacyEmployeeRoleToRoleType('role.custom_solicitor', [
          {
            id: 'role.custom_solicitor',
            listKey: 'employee_role',
            label: 'Custom Role Title',
            systemKey: 'solicitor',
            sortOrder: 1,
            active: true,
          },
        ]),
      ).toMatchObject({
        roleType: 'Fee earner',
        engagementType: 'Employee',
        legacyEmployeeRoleId: 'role.custom_solicitor',
      });

      const org = buildDefaultOrgStructure({ legalName: 'Test Firm LLP' });
      const resolvedRealEstate = resolveOrgDepartment('department.real_estate', org);
      expect(resolvedRealEstate?.id).toBe('DEPT-RE');
      expect(resolvedRealEstate?.parentDivisionId).toBe('DIV-LEGAL');
      expect(resolvedRealEstate?.defaultCostCentreId).toBe('CC-RE');

      const store = loadCommittedSeedStore();
      // Add an employee with an unmapped legacy role & department to verify migration reporting
      const customPerson: Person = {
        ...store.people[0],
        id: 'P-999901',
        firstName: 'Test',
        surname: 'Unmapped',
        isEmployee: true,
        employeeRoleId: 'employee_role.unknown_custom',
        departmentId: 'department.unknown_custom',
        employment: null,
      };
      const migration = migrateEmployeesToEmploymentRecords(
        [...store.people, customPerson],
        store.values,
        store.orgStructure,
        store.pmsLinks,
        'notalawfirm.example',
      );

      expect(migration.report.migratedCount).toBeGreaterThanOrEqual(1);
      expect(
        migration.report.unmappedRecords.some(
          (u) => u.personId === 'P-999901' && u.field === 'employeeRoleId',
        ),
      ).toBe(true);
      expect(
        migration.report.unmappedRecords.some(
          (u) => u.personId === 'P-999901' && u.field === 'departmentId',
        ),
      ).toBe(true);
    });
  });

  describe('3. Effective dating (movers & rate changes)', () => {
    it('preserves history with effectiveFrom and effectiveTo when department, job title, grade, office, line manager, FTE or charge-out rate changes', () => {
      const store = loadCommittedSeedStore();
      const empPerson = store.people.find((p) => p.id === 'P-000002')!;
      const prevEmp = empPerson.employment!;

      const nextEmp: EmploymentRecord = {
        ...prevEmp,
        jobTitle: 'Partner',
        gradeOrBand: 'Equity Partner',
        departmentId: 'DEPT-CORP',
        effectiveFrom: '2026-05-01',
        contract: {
          ...prevEmp.contract!,
          fte: 0.8,
        },
        feeEarner: {
          ...prevEmp.feeEarner!,
          chargeOutRateGbp: 425,
          chargeOutRateEffectiveFrom: '2026-05-01',
        },
      };

      const dated = applyEffectiveDatedEmploymentHistory(
        prevEmp,
        nextEmp,
        'P-000004',
        '2026-05-01T09:00:00Z',
      );
      expect(dated.assignmentHistory.length).toBeGreaterThanOrEqual(2);
      const closedEntry = dated.assignmentHistory.find((h) => h.effectiveTo !== null);
      const currentEntry = dated.assignmentHistory.find((h) => h.effectiveTo === null);
      expect(closedEntry).toBeDefined();
      expect(currentEntry?.jobTitle).toBe('Partner');
      expect(currentEntry?.departmentId).toBe('DEPT-CORP');
      expect(currentEntry?.fte).toBe(0.8);

      const rateHistory = dated.feeEarner?.chargeOutRateHistory ?? [];
      expect(rateHistory.length).toBeGreaterThanOrEqual(2);
      expect(rateHistory.find((r) => r.effectiveTo === null)?.rateGbpPerHour).toBe(425);
    });
  });

  describe('4. Four conversion paths & single Person record rule', () => {
    it('Path A & B (Contact / Client -> Employee): keeps single person record, preserves external contact jobTitle, detects open matter party conflict, and flags to Risk for an information barrier', async () => {
      const store = loadCommittedSeedStore();
      // Find a non-employee person who is a party or instructing contact on an open matter
      const nonEmployeeParty = store.people.find(
        (p) =>
          !p.isEmployee &&
          !p.employment &&
          findOpenMattersWherePersonIsParty(p.id, store.matters).length > 0,
      )!;
      expect(nonEmployeeParty).toBeDefined();
      const externalJobTitle = nonEmployeeParty.jobTitle;

      const conflicts = findOpenMattersWherePersonIsParty(nonEmployeeParty.id, store.matters);
      expect(conflicts.length).toBeGreaterThan(0);

      // Save this existing contact/client as joining the firm (Employee) via System Admin P-000004
      const res = await runAsTestActor('P-000004', () =>
        savePersonRecord(
          {
            ...nonEmployeeParty,
            firstName: nonEmployeeParty.firstName,
            surname: nonEmployeeParty.surname,
            dateOfBirth: nonEmployeeParty.dateOfBirth || '1985-06-15',
            isEmployee: true,
          },
          {
            id: nonEmployeeParty.id,
            byId: 'P-000004',
            mfaVerified: true,
            worksAtFirm: true,
            employmentSubmitted: {
              engagementType: 'Employee',
              status: 'Pre-start',
              employeeNumber: 'EMP-99881',
              employingEntityId: 'LE-PV-LLP',
              jobTitle: 'Associate',
              gradeOrBand: 'Band 3',
              roleType: 'Fee earner',
              divisionId: 'DIV-LEGAL',
              departmentId: 'DEPT-RE',
              teamOrPracticeGroupId: 'TEAM-RE-COMM',
              officeId: 'OFF-CDF',
              costCentreId: 'CC-RE',
              profitCentreId: 'PC-RE',
              isTopOfHierarchy: false,
              lineManagerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              timesheetApproverId: 'P-000001',
              holidayApproverId: 'P-000001',
              onboardingBuddyId: null,
              effectiveFrom: '2026-06-01',
              effectiveTo: null,
              contract: {
                startDate: '2026-06-01',
                continuousServiceDate: '2026-06-01',
                contractType: 'Permanent',
                fixedTermEndDate: null,
                fte: 1.0,
                workingPattern: 'Full-time',
                workingPatternNotes: '',
                workLocationArrangement: 'Hybrid',
                probationPeriodMonths: 6,
                probationEndDate: '2026-12-01',
                probationEndDateOverridden: false,
                probationOutcome: 'Pending',
                noticePeriod: '3 months',
                holidayEntitlementDays: 25,
                leavingDate: null,
                leavingReasonId: null,
                eligibleForRehire: 'Yes',
                keepAsContactOnLeave: true,
                hrRetentionUntil: null,
              },
              feeEarner: {
                timekeeperCode: 'FE-NEW99881',
                chargeOutRateGbp: 275,
                chargeOutRateEffectiveFrom: '2026-06-01',
                chargeOutRateHistory: [],
                chargeableHoursTarget: 1400,
                billingApprovalLimitGbp: 2500,
                sraNumber: 'SRA-99881',
                practisingCertificateStatus: 'Current',
                practisingCertificateRenewalDate: '2026-10-31',
                admissionDate: '2020-09-01',
              },
            },
          },
        ),
      );

      expect(res.errors).toBeUndefined();
      // Same person ID is preserved — never duplicated
      expect(res.person.id).toBe(nonEmployeeParty.id);
      // External contact job title is not overwritten by firm job title
      expect(res.person.jobTitle).toBe(externalJobTitle);
      expect(res.person.employment?.jobTitle).toBe('Associate');
      // Conflict check on hire flagged to Risk for information barrier
      expect(res.person.employment?.conflictCheckOnHire?.flaggedToRisk).toBe(true);
      expect(res.person.employment?.conflictCheckOnHire?.informationBarrierConsidered).toBe(
        true,
      );
      expect(res.person.employment?.conflictCheckOnHire?.openMatterIds.length).toBeGreaterThan(
        0,
      );
    });

    it('Path C (Employee -> Client): marks matter as staff matter with restricted access and shows Right-to-Work evidence on file without auto-completing Client ID verification', async () => {
      const store = loadCommittedSeedStore();
      const employeeClient = store.people.find((p) => p.id === 'P-000002')!;
      const initialVerificationStatus = employeeClient.verificationStatusId;

      const rtwEvidence = getRightToWorkEvidenceOnFile(employeeClient);
      expect(rtwEvidence.hasEvidence).toBe(true);
      expect(employeeClient.verificationStatusId).toBe(initialVerificationStatus);

      // Create a matter where active employee P-000002 is the client
      const staffCheck = computeStaffMatterStatus(
        {
          clientId: 'P-000002',
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000001',
          teamMemberIds: [],
        },
        store.people,
      );
      expect(staffCheck.isStaffMatter).toBe(true);
      expect(staffCheck.restrictedAccessUserIds).toContain('P-000001');

      const templateMatter = store.matters[0];
      const verifiedSession = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000001',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000001',
          email: 'rhian.morgan@notalawfirm.example',
          displayName: 'Rhian Morgan',
          entraRoles: ['partner'],
          mappedRoles: ['partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      const matterRes = await runWithActiveActorSession(
        {
          personId: 'P-000001',
          tenantId: 'not-a-law-firm',
          tokenRoles: ['partner'],
          expiresAtMs: Date.now() + 3600_000,
          verifiedSession,
        },
        async () =>
          saveMatterRecord(
            {
              title: 'Residential purchase for staff member',
              clientId: 'P-000002',
              practiceAreaId: templateMatter.practiceAreaId,
              workTypeSubcategoryId: templateMatter.workTypeSubcategoryId,
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000001',
              teamMemberIds: [],
              conflictCheckRecord: {
                status: 'Cleared',
                outcomeLabel: 'Cleared by fee earner',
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
            },
            { byId: 'P-000001' },
          ),
      );
      expect(matterRes.errors).toBeUndefined();
      expect(matterRes.matter).not.toBeNull();
      expect(matterRes.matter!.isStaffMatter).toBe(true);

      // Involved partner P-000001 can access; uninvolved fee earner P-000005 cannot browse by default
      const p1 = store.people.find((p) => p.id === 'P-000001')!;
      const p5 = store.people.find((p) => p.id === 'P-000005')!;
      const mId = matterRes.matter!.id;
      const barrierTargetKeys = collectBarrierTargetKeysForRecords({
        matters: [matterRes.matter!],
      });
      const coveredTargetKeys = [
        ...barrierTargetKeys.matterIds.map((id) => toBarrierTargetKey('matter', id)),
        ...barrierTargetKeys.personIds.map((id) => toBarrierTargetKey('person', id)),
        ...barrierTargetKeys.organisationIds.map((id) => toBarrierTargetKey('organisation', id)),
        ...barrierTargetKeys.documentIds.map((id) => toBarrierTargetKey('document', id)),
      ];
      const p1BarrierCtx = createViewerBarrierContextInternal({
        tenantId: 'not-a-law-firm',
        viewerId: 'P-000001',
        coveredTargetKeys,
      });
      const p5BarrierCtx = createViewerBarrierContextInternal({
        tenantId: 'not-a-law-firm',
        viewerId: 'P-000005',
        coveredTargetKeys,
      });
      expect(canUserAccessMatter(matterRes.matter!, 'P-000001', p1, undefined, p1BarrierCtx)).toBe(true);
      expect(canUserAccessMatter(matterRes.matter!, 'P-000005', p5, undefined, p5BarrierCtx)).toBe(false);
    });

    it('Path D (Employee -> Leaver -> Contact): sets status to Leaver, deactivates firm-issued email/extension, keeps personal contact details & marketing consent, hides from employee selectors, and supports reassigning owned records', async () => {
      await runAsTestActor('P-000004', async () => {
        const store = loadCommittedSeedStore();
        const target = (
          await getPartyRepository().getPersonById<Person>(
            testDataResetContext(),
            'P-000005',
          )
        )!;
        const personalEmail = {
          id: 'em-personal-5',
          address: 'personal.contact@example.com',
          typeId: 'email_type.personal',
          isPrimary: false,
          firmIssued: false,
          active: true,
        };

        const saveRes = await savePersonRecord(
          {
            ...target,
            firstName: target.firstName,
            surname: target.surname,
            emails: [...target.emails, personalEmail],
            marketingConsentId: 'marketing_consent.opted_in',
          },
          {
            id: target.id,
            byId: 'P-000004',
            mfaVerified: true,
            worksAtFirm: true,
            keepAsContactOnLeave: true,
            employmentSubmitted: {
              ...target.employment!,
              status: 'Leaver',
              effectiveTo: '2026-08-31',
              contract: {
                ...target.employment!.contract!,
                leavingDate: '2026-08-31',
                leavingReasonId: 'leaving_reason.resignation',
                keepAsContactOnLeave: true,
              },
            },
          },
        );

        expect(saveRes.errors).toBeUndefined();
        const leaverUpdated = saveRes.person;
        expect(leaverUpdated.isEmployee).toBe(false);
        expect(leaverUpdated.employment?.status).toBe('Leaver');
        expect(leaverUpdated.employment?.effectiveTo).toBe('2026-08-31');
        expect(leaverUpdated.employment?.contract?.hrRetentionUntil).toBe('2032-08-31');

        // Firm-issued work email & phone are marked inactive; personal email & marketing consent remain active
        const firmEmail = leaverUpdated.emails.find((e) => e.firmIssued);
        const keptPersonal = leaverUpdated.emails.find(
          (e) => e.address === 'personal.contact@example.com',
        );
        expect(firmEmail?.active).toBe(false);
        expect(keptPersonal?.active).toBe(true);
        expect(leaverUpdated.marketingConsentId).toBe('marketing_consent.opted_in');

        // R154: An email on the configured primaryDomain is deactivated on leave even if firmIssued was false, whereas a personal domain is never inferred as the firm's
        const unflaggedFirmDomainEmail = {
          id: 'em-unflagged-firm-5',
          address: 'unflagged.work@notalawfirm.example',
          typeId: 'email_type.other',
          isPrimary: false,
          firmIssued: false,
          active: true,
        };
        const secondLeaverSave = await savePersonRecord(
          {
            ...leaverUpdated,
            emails: [...leaverUpdated.emails, unflaggedFirmDomainEmail],
          },
          {
            id: target.id,
            byId: 'P-000004',
            worksAtFirm: true,
            keepAsContactOnLeave: true,
            employmentSubmitted: {
              ...leaverUpdated.employment!,
              status: 'Leaver',
            },
          },
        );
        expect(
          secondLeaverSave.person.emails.find(
            (e) => e.address === 'unflagged.work@notalawfirm.example',
          )?.active,
        ).toBe(false);
        expect(
          secondLeaverSave.person.emails.find(
            (e) => e.address === 'personal.contact@example.com',
          )?.active,
        ).toBe(true);

        // Selector rules: Leaver is no longer selectable, and existing references show "Left"
        expect(isSelectableInEmployeeDropdown(leaverUpdated)).toBe(false);
        expect(isLeaverPerson(leaverUpdated)).toBe(true);
        expect(formatEmployeeSelectorOptionLabel(leaverUpdated, store.values)).toContain(
          'Left',
        );

        // Assign a person record to this leaver and test reassignment
        const [beforePeople, beforeOrgs, beforeMatters, beforeTasks, beforeEnquiries] = await Promise.all([
          getPartyRepository().listAllPeople<Person>(testDataResetContext()),
          getPartyRepository().listAllOrganisations<Organisation>(
            testDataResetContext(),
          ),
          getMatterRepository().listAllMattersUnfiltered<Matter>(testDataResetContext()),
          getTaskWorkflowRepository().listAllTasksUnfiltered(testDataResetContext()),
          getIntakeQuoteRepository().listAllEnquiriesUnfiltered(testDataResetContext()),
        ]);
        beforePeople[0].relationshipOwnerId = leaverUpdated.id;
        await getPartyRepository().putPerson(
          testDataResetContext(),
          beforePeople[0],
        );
        const ownedBefore = findRecordsOwnedByLeavers(
          beforePeople,
          beforeOrgs,
          beforeMatters,
          beforeTasks,
          beforeEnquiries,
          leaverUpdated.id,
        );
        expect(ownedBefore.length).toBeGreaterThan(0);

        const reassignRes = await reassignLeaverOwnedRecords(
          leaverUpdated.id,
          'P-000001',
          'P-000004',
        );
        expect(reassignRes.errors).toBeUndefined();
        expect(reassignRes.reassignedCount).toBeGreaterThan(0);

        const [afterPeople, afterOrgs, afterMatters, afterTasks, afterEnquiries] = await Promise.all([
          getPartyRepository().listAllPeople<Person>(testDataResetContext()),
          getPartyRepository().listAllOrganisations<Organisation>(
            testDataResetContext(),
          ),
          getMatterRepository().listAllMattersUnfiltered<Matter>(testDataResetContext()),
          getTaskWorkflowRepository().listAllTasksUnfiltered(testDataResetContext()),
          getIntakeQuoteRepository().listAllEnquiriesUnfiltered(testDataResetContext()),
        ]);
        const ownedAfter = findRecordsOwnedByLeavers(
          afterPeople,
          afterOrgs,
          afterMatters,
          afterTasks,
          afterEnquiries,
          leaverUpdated.id,
        );
        expect(ownedAfter.length).toBe(0);
        await resetAllDemoData('P-000001', testDataResetContext());
      });
    });

    it('excludes closed/archived/aborted matters and includes team/relationship/recordOwner roles, quotes, key dates, and register records (R1139)', () => {
      const store = loadCommittedSeedStore();
      const leaver = {
        ...store.people.find((p) => p.id === 'P-000002')!,
        employment: {
          ...store.people.find((p) => p.id === 'P-000002')!.employment!,
          status: 'Leaver' as const,
        },
      };
      const baseMatter = store.matters[0]!;
      const openTeamMatter = {
        ...baseMatter,
        id: 'M-LH-OPEN-TEAM',
        matterStatusId: 'matter_status.active',
        closedAt: null,
        responsiblePartnerId: 'P-000001',
        supervisingPartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        teamMemberIds: [leaver.id],
        relationshipPartnerId: leaver.id,
        recordOwnerId: leaver.id,
      };
      const closedMatter = {
        ...baseMatter,
        id: 'M-LH-CLOSED',
        matterStatusId: 'matter_status.closed',
        closedAt: '2026-10-01',
        leadFeeEarnerId: leaver.id,
      };
      const archivedMatter = {
        ...baseMatter,
        id: 'M-LH-ARCHIVED',
        matterStatusId: 'matter_status.archived',
        closedAt: '2026-10-01',
        leadFeeEarnerId: leaver.id,
      };
      const abortedMatter = {
        ...baseMatter,
        id: 'M-LH-ABORTED',
        matterStatusId: 'matter_status.aborted',
        closedAt: '2026-10-01',
        leadFeeEarnerId: leaver.id,
      };
      const items = findRecordsOwnedByLeavers(
        [leaver],
        [],
        [openTeamMatter, closedMatter, archivedMatter, abortedMatter] as Matter[],
        [],
        [],
        leaver.id,
        {
          choiceValues: store.values,
          quotes: [
            { id: 'Q-OPEN', reference: 'QUO-1', status: 'Sent', feeEarnerId: leaver.id } as never,
            { id: 'Q-WON', reference: 'QUO-2', status: 'Accepted', feeEarnerId: leaver.id } as never,
          ],
          keyDates: [
            { id: 'KD-OPEN', title: 'Limitation', status: 'Active', responsiblePersonIds: [leaver.id] } as never,
            { id: 'KD-DONE', title: 'Done', status: 'Completed', responsiblePersonIds: [leaver.id] } as never,
          ],
          registerRecords: [
            { id: 'RR-OPEN', reference: 'UND-1', registerTypeKey: 'undertaking', title: 'Open', status: 'open', ownerId: leaver.id } as never,
            { id: 'RR-DONE', reference: 'UND-2', registerTypeKey: 'undertaking', title: 'Closed', status: 'discharged', ownerId: leaver.id } as never,
          ],
          registerTypes: [
            {
              key: 'undertaking',
              states: [
                { key: 'open', isTerminal: false },
                { key: 'discharged', isTerminal: true },
              ],
            } as never,
          ],
        },
      );
      const ids = items.map((i) => `${i.recordType}:${i.recordId}:${i.roleField}`);
      expect(ids).toContain('matter:M-LH-OPEN-TEAM:teamMemberIds');
      expect(ids).toContain('matter:M-LH-OPEN-TEAM:relationshipPartnerId');
      expect(ids).toContain('matter:M-LH-OPEN-TEAM:recordOwnerId');
      expect(ids.some((s) => s.includes('M-LH-CLOSED'))).toBe(false);
      expect(ids.some((s) => s.includes('M-LH-ARCHIVED'))).toBe(false);
      expect(ids.some((s) => s.includes('M-LH-ABORTED'))).toBe(false);
      expect(ids).toContain('quote:Q-OPEN:preparedById');
      expect(ids.some((s) => s.includes('Q-WON'))).toBe(false);
      expect(ids).toContain('key_date:KD-OPEN:responsiblePersonIds');
      expect(ids.some((s) => s.includes('KD-DONE'))).toBe(false);
      expect(ids).toContain('register_record:RR-OPEN:ownerId');
      expect(ids.some((s) => s.includes('RR-DONE'))).toBe(false);
    });
  });

  describe('5. API & UI permissions and audit logging', () => {
    it('enforces employee:view_core, employee:edit_core, employee:hr_restricted, employee:payroll, and employee:sensitive at the API level and logs views/updates', async () => {
      const store = loadCommittedSeedStore();
      // P-000004 is System Administrator / HR Admin (all 5 permissions)
      const adminUser = store.people.find((p) => p.id === 'P-000004')!;
      // Create a basic employee with only employee:view_core
      const basicUser: Person = {
        ...store.people.find((p) => p.id === 'P-000002')!,
        id: 'P-BASIC-VIEWER',
        appRole: null,
        roles: [],
        employeeRoleId: 'employee_role.solicitor',
        departmentId: 'department.real_estate',
        employeePermissions: ['employee:view_core'],
      };

      const adminPerms = resolveEmployeePermissions(adminUser, store.people, store.teams);
      const basicPerms = resolveEmployeePermissions(basicUser, store.people, store.teams);

      expect(adminPerms).toContain('employee:payroll');
      expect(adminPerms).toContain('employee:sensitive');
      expect(basicPerms).toEqual(['employee:view_core']);

      // API filtering: basicUser receives core employment & systems, but NOT contract, rightToWork, payroll, or emergencyContacts
      const targetEmp = store.people.find((p) => p.id === 'P-000002')!;
      const filteredForBasic = filterEmploymentForUser(
        targetEmp.employment,
        basicUser,
        store.people,
        store.teams,
      );
      expect(filteredForBasic?.jobTitle).toBeDefined();
      expect(filteredForBasic?.contract).toBeUndefined();
      expect(filteredForBasic?.rightToWork).toBeUndefined();
      expect(filteredForBasic?.payroll).toBeUndefined();
      expect(filteredForBasic?.emergencyContacts).toBeUndefined();

      // Production loaders for non-payroll/non-sensitive user P-000002 omit sensitive records and payroll
      const [shellForP2, peopleForP2, p1Detail] = await runAsTestActor('P-000002', () =>
        Promise.all([
          loadShellContext('P-000002'),
          loadPeopleListPageData('P-000002', { pageSize: 200 }),
          loadPersonDetailPageData('P-000002', 'P-000001'),
        ]),
      );
      expect('employeeSensitiveRecords' in shellForP2).toBe(false);
      expect(shellForP2.currentUser.employment?.payroll).toBeUndefined();
      const p1InShell = shellForP2.employees.find((p) => p.id === 'P-000001')!;
      expect(p1InShell.employment?.payroll).toBeUndefined();
      const p1InList = peopleForP2.people.find((p) => p.id === 'P-000001')!;
      expect(p1InList.employment?.payroll).toBeUndefined();
      expect(p1Detail && !('redirectTo' in p1Detail) && p1Detail.canViewPayroll).toBe(false);
      expect(
        p1Detail && !('redirectTo' in p1Detail)
          ? p1Detail.person.employment?.payroll
          : 'unexpected',
      ).toBeUndefined();

      await runAsTestActor('P-000004', async () => {
        // Audit logging when viewing payroll or sensitive details via getEmployeeDetailsForUser & logEmployeeRestrictedAccess
        const hrAudit = async () => [
          ...(await listAuditEntriesForRecord('employee_payroll', 'P-000002', 'P-000004', { limit: 1000 })),
          ...(await listAuditEntriesForRecord('employee_sensitive', 'P-000002', 'P-000004', { limit: 1000 })),
        ];
        const auditBefore = await hrAudit();
        const payrollViewsBefore = auditBefore.filter((a) => a.action === 'view-payroll').length;
        const sensitiveViewsBefore = auditBefore.filter((a) => a.action === 'view-sensitive').length;
        const detailsRes = await getEmployeeDetailsForUser('P-000002', 'P-000004', {
          logViewPayroll: true,
          logViewSensitive: true,
        });
        expect(detailsRes.errors).toBeUndefined();
        const auditAfter = await hrAudit();
        expect(auditAfter.length).toBeGreaterThan(auditBefore.length);
        expect(auditAfter.filter((a) => a.action === 'view-payroll').length).toBe(payrollViewsBefore + 1);
        expect(auditAfter.filter((a) => a.action === 'view-sensitive').length).toBe(sensitiveViewsBefore + 1);

        const logRes = await logEmployeeRestrictedAccess(
          'P-000002',
          'payroll',
          'P-000004',
          'Revealed masked NI and bank details in UI',
        );
        expect(logRes.error).toBeUndefined();
        expect(logRes.auditEntry?.action).toBe('view-payroll');
      });
    });

    it('preserves existing employeeSensitiveRecords[id] when saving a person without sensitiveSubmitted (R76)', async () => {
      await runAsTestActor('P-000004', async () => {
        const target = (
          await getPartyRepository().getPersonById<Person>(
            testDataResetContext(),
            'P-000002',
          )
        )!;

        // First save a sensitive record on P-000002 as HR Admin P-000004
        await savePersonRecord(
          {
            ...target,
            firstName: target.firstName,
            surname: target.surname,
          },
          {
            id: target.id,
            byId: 'P-000004',
            worksAtFirm: true,
            employmentSubmitted: target.employment,
            sensitiveSubmitted: {
              reasonableAdjustmentsNeeded: 'Ergonomic standing desk and dual monitors',
            },
          },
        );
        expect(
          (
            await getHrAndRbacRepository().getSensitiveRecord(
              testDataResetContext(),
              target.id,
            )
          )?.reasonableAdjustmentsNeeded,
        ).toBe('Ergonomic standing desk and dual monitors');

        const countSensitiveAudit = async (action: string) =>
          (
            await listAuditEntriesForRecord('employee_sensitive', target.id, 'P-000004', { limit: 1000 })
          ).filter((a) => a.recordId === target.id && a.action === action).length;
        const sensitiveAuditCountBefore = await countSensitiveAudit('update-sensitive');

        // Form helper sends null unless the sensitive section was both revealed and edited
        expect(
          buildSensitiveSubmissionPayload({
            isEmployee: true,
            canSensitive: true,
            sensitiveRevealed: false,
            sensitiveEdited: false,
            reasonableAdjustments: '',
            diversityAnswers: emptyDiversityAnswers(),
          }),
        ).toBeNull();
        expect(
          buildSensitiveSubmissionPayload({
            isEmployee: true,
            canSensitive: true,
            sensitiveRevealed: true,
            sensitiveEdited: false,
            reasonableAdjustments: 'Opened but not edited',
            diversityAnswers: emptyDiversityAnswers(),
          }),
        ).toBeNull();
        expect(
          buildSensitiveSubmissionPayload({
            isEmployee: true,
            canSensitive: true,
            sensitiveRevealed: true,
            sensitiveEdited: true,
            reasonableAdjustments: 'Screen reader licence',
            diversityAnswers: emptyDiversityAnswers(),
          }),
        ).toEqual({
          reasonableAdjustmentsNeeded: 'Screen reader licence',
          diversity: emptyDiversityAnswers(),
        });

        // Server enforcement: even if a caller sends a blank sensitiveSubmitted payload without opening/editing
        // the sensitive section, savePersonRecord refuses to overwrite the existing sensitive record
        const uneditedServerAttempt = await savePersonRecord(
          {
            ...target,
            firstName: target.firstName,
            surname: target.surname,
            preferredName: 'Daf',
          },
          {
            id: target.id,
            byId: 'P-000004',
            worksAtFirm: true,
            employmentSubmitted: target.employment,
            sensitiveSubmitted: {
              reasonableAdjustmentsNeeded: '',
              diversity: emptyDiversityAnswers(),
            },
            sensitiveSectionOpened: false,
            sensitiveSectionEdited: false,
          },
        );
        expect(uneditedServerAttempt.errors).toBeUndefined();
        expect(
          (
            await getHrAndRbacRepository().getSensitiveRecord(
              testDataResetContext(),
              target.id,
            )
          )?.reasonableAdjustmentsNeeded,
        ).toBe('Ergonomic standing desk and dual monitors');

        // Now save P-000002 again (e.g. updating preferredName) without revealing/submitting sensitive section
        const updateRes = await savePersonRecord(
          {
            ...target,
            firstName: target.firstName,
            surname: target.surname,
            preferredName: 'Daf',
          },
          {
            id: target.id,
            byId: 'P-000004',
            worksAtFirm: true,
            employmentSubmitted: target.employment,
            sensitiveSubmitted: null,
          },
        );
        expect(updateRes.errors).toBeUndefined();
        expect(
          (
            await getHrAndRbacRepository().getSensitiveRecord(
              testDataResetContext(),
              target.id,
            )
          )?.reasonableAdjustmentsNeeded,
        ).toBe('Ergonomic standing desk and dual monitors');
        const sensitiveAuditCountAfter = await countSensitiveAudit('update-sensitive');
        expect(sensitiveAuditCountAfter).toBe(sensitiveAuditCountBefore);

        // When both sensitiveSectionOpened and sensitiveSectionEdited are true, server applies the update
        await savePersonRecord(
          {
            ...target,
            firstName: target.firstName,
            surname: target.surname,
          },
          {
            id: target.id,
            byId: 'P-000004',
            worksAtFirm: true,
            employmentSubmitted: target.employment,
            sensitiveSubmitted: {
              reasonableAdjustmentsNeeded: 'Ergonomic standing desk and dual monitors',
            },
            sensitiveSectionOpened: true,
            sensitiveSectionEdited: true,
          },
        );

        // R103 & R76: Calling getEmployeeDetailsForUser without logViewSensitive: true returns sensitive: null and writes no view-sensitive audit entry
        const viewAuditCountBefore = await countSensitiveAudit('view-sensitive');
        const unrevealed = await getEmployeeDetailsForUser(target.id, 'P-000004');
        expect(unrevealed.sensitive).toBeNull();
        const viewAuditCountAfterUnrevealed = await countSensitiveAudit('view-sensitive');
        expect(viewAuditCountAfterUnrevealed).toBe(viewAuditCountBefore);

        // Revealing on demand via getEmployeeDetailsForUser with logViewSensitive: true returns the preserved record and logs view-sensitive
        const revealed = await getEmployeeDetailsForUser(target.id, 'P-000004', {
          logViewSensitive: true,
        });
        expect(revealed.sensitive?.reasonableAdjustmentsNeeded).toBe(
          'Ergonomic standing desk and dual monitors',
        );
        const viewAuditCountAfterRevealed = await countSensitiveAudit('view-sensitive');
        expect(viewAuditCountAfterRevealed).toBe(viewAuditCountBefore + 1);
      });
    });
  });

  describe('6. New Matter department pre-selection and department-scoped dropdowns', () => {
    it('pre-selects Department, Responsible Partner (from Supervising Partner), and Fee Earner for a fee earner in a legal department', async () => {
      const shell = await runAsTestActor('P-000002', () =>
        loadShellContext('P-000002'),
      ); // Dafydd Evans (Real Estate Fee Earner)
      const practiceAreas = shell.values.filter(
        (v) => v.listKey === 'work_type' && !v.parentId && v.active,
      );

      const defaults = resolveNewMatterDepartmentDefaults({
        currentUser: shell.currentUser,
        allPeople: shell.filteredStaffPeople,
        employees: shell.employees,
        practiceAreas,
      });

      expect(defaults.practiceAreaId).toBe('work_type.real_estate_and_property');
      expect(defaults.responsiblePartnerId).toBe('P-000001'); // Rhian Morgan (Supervising Partner)
      expect(defaults.leadFeeEarnerId).toBe('P-000002'); // Dafydd Evans (logged-in fee earner)
    });

    it('pre-selects Department and Responsible Partner but leaves Fee Earner blank for support staff in a legal department', async () => {
      const shell = await runAsTestActor('P-000010', () =>
        loadShellContext('P-000010'),
      ); // Nia Edwards (Real Estate Legal Secretary)
      const practiceAreas = shell.values.filter(
        (v) => v.listKey === 'work_type' && !v.parentId && v.active,
      );

      const defaults = resolveNewMatterDepartmentDefaults({
        currentUser: shell.currentUser,
        allPeople: shell.filteredStaffPeople,
        employees: shell.employees,
        practiceAreas,
      });

      expect(defaults.practiceAreaId).toBe('work_type.real_estate_and_property');
      expect(defaults.responsiblePartnerId).toBe('P-000001'); // Rhian Morgan (Supervising Partner)
      expect(defaults.leadFeeEarnerId).toBeNull();
    });

    it('does not pre-select Department, Responsible Partner, or Fee Earner when logged-in user is in a Business Services department', async () => {
      const shell = await runAsTestActor('P-000009', () =>
        loadShellContext('P-000009'),
      ); // Gethin Powell (Finance)
      const practiceAreas = shell.values.filter(
        (v) => v.listKey === 'work_type' && !v.parentId && v.active,
      );

      const defaults = resolveNewMatterDepartmentDefaults({
        currentUser: shell.currentUser,
        allPeople: shell.filteredStaffPeople,
        employees: shell.employees,
        practiceAreas,
      });

      expect(defaults.practiceAreaId).toBe('');
      expect(defaults.responsiblePartnerId).toBeNull();
      expect(defaults.leadFeeEarnerId).toBeNull();
    });

    it('filters Responsible Partner and Fee Earner dropdown options strictly to people in the relevant department', async () => {
      const shell = await runAsTestActor('P-000001', () =>
        loadShellContext('P-000001'),
      );
      const practiceAreas = shell.values.filter(
        (v) => v.listKey === 'work_type' && !v.parentId && v.active,
      );

      const rePeople = filterEmployeesForMatterDepartment({
        employees: shell.employees,
        practiceAreaId: 'work_type.real_estate_and_property',
        practiceAreas,
      });
      expect(rePeople.map((p) => p.id)).toContain('P-000001'); // Rhian Morgan
      expect(rePeople.map((p) => p.id)).toContain('P-000002'); // Dafydd Evans
      expect(rePeople.map((p) => p.id)).not.toContain('P-000005'); // Siân Llewellyn (Private Client)
      expect(rePeople.map((p) => p.id)).not.toContain('P-000006'); // Owain Jenkins (Dispute Resolution)

      const pcPeople = filterEmployeesForMatterDepartment({
        employees: shell.employees,
        practiceAreaId: 'work_type.private_client',
        practiceAreas,
      });
      expect(pcPeople.map((p) => p.id)).toContain('P-000005'); // Siân Llewellyn
      expect(pcPeople.map((p) => p.id)).not.toContain('P-000001'); // Rhian Morgan (Real Estate)
      expect(pcPeople.map((p) => p.id)).not.toContain('P-000002'); // Dafydd Evans (Real Estate)
    });
  });

  describe('R512: New employee records do not fabricate compliance, vetting, payroll, or rate facts', () => {
    it('R512: createDefaultEmploymentRecord and savePersonRecord without employment payload default compliance/HR/payroll/feeEarner facts to null, empty, or Not recorded', async () => {
      const def = createDefaultEmploymentRecord({
        person: {
          id: 'P-999',
          firstName: 'Test',
          surname: 'Joiner',
          employeeRoleId: 'employee_role.solicitor',
          departmentId: 'DEPT-RE',
        },
        allPeople: [],
        byId: 'P-000001',
        nowIso: '2026-11-19T10:00:00.000Z',
        primaryDomain: 'notalawfirm.example',
      });

      expect(def.contract?.probationOutcome).toBe('Not recorded');
      expect(def.contract?.eligibleForRehire).toBeNull();

      expect(def.feeEarner?.chargeOutRateGbp).toBeNull();
      expect(def.feeEarner?.chargeOutRateEffectiveFrom).toBeNull();
      expect(def.feeEarner?.chargeOutRateHistory).toEqual([]);
      expect(def.feeEarner?.chargeableHoursTarget).toBeNull();
      expect(def.feeEarner?.billingApprovalLimitGbp).toBeNull();
      expect(def.feeEarner?.practisingCertificateStatus).toBe('');
      expect(def.feeEarner?.practisingCertificateRenewalDate).toBeNull();
      expect(def.feeEarner?.admissionDate).toBeNull();

      expect(def.rightToWork?.checkDate).toBeNull();
      expect(def.rightToWork?.method).toBe('');
      expect(def.rightToWork?.documentType).toBe('');
      expect(def.rightToWork?.dbsCheckType).toBe('');
      expect(def.rightToWork?.dbsCheckDate).toBeNull();
      expect(def.rightToWork?.dbsOutcome).toBe('');
      expect(def.rightToWork?.referencesReceived).toBeNull();
      expect(def.rightToWork?.referencesReceivedDate).toBeNull();

      expect(def.payroll?.externalPayrollReference).toBe('');
      expect(def.payroll?.bankAccountName).toBe('');
      expect(def.payroll?.starterDeclarationOrP45).toBe('Not recorded');
      expect(def.payroll?.studentLoanPlan).toBe('Not recorded');
      expect(def.payroll?.pensionAutoEnrolmentStatus).toBe('Not recorded');

      expect(def.systems?.buildingPassNumber).toBe('');
      expect(def.systems?.dataProtectionTrainingCompletedAt).toBeNull();
      expect(def.systems?.amlTrainingCompletedAt).toBeNull();
      expect(def.systems?.infoSecTrainingCompletedAt).toBeNull();

      // End-to-end savePersonRecord without an explicit employment payload (as an HR & payroll admin)
      const saveRes = await runAsTestActor(
        'P-000004',
        () =>
          savePersonRecord(
            {
              firstName: 'Siobhan',
              surname: 'Newstarter',
              isEmployee: true,
              employeeRoleId: 'employee_role.solicitor',
              departmentId: 'DEPT-RE',
            },
            { byId: 'P-000004', mfaVerified: true },
          ),
        { roles: ['admin'], mfaVerified: true },
      );
      expect(saveRes.errors).toBeUndefined();
      expect(saveRes.person).not.toBeNull();
      const details = await runAsTestActor(
        'P-000004',
        () =>
          getEmployeeDetailsForUser(saveRes.person!.id, 'P-000004', {
            logViewPayroll: true,
          }),
        { roles: ['admin'], mfaVerified: true },
      );
      expect(details.employment?.contract?.probationOutcome).toBe('Not recorded');
      expect(details.employment?.contract?.eligibleForRehire).toBeNull();
      expect(details.employment?.rightToWork?.dbsOutcome).toBe('');
      expect(details.employment?.rightToWork?.dbsCheckDate).toBeNull();
      expect(details.employment?.rightToWork?.referencesReceived).toBeNull();
      expect(details.employment?.rightToWork?.documentType).toBe('');
      expect(details.employment?.payroll?.starterDeclarationOrP45).toBe('Not recorded');
      expect(details.employment?.payroll?.pensionAutoEnrolmentStatus).toBe('Not recorded');
      expect(details.employment?.feeEarner?.chargeOutRateGbp).toBeNull();
      expect(details.employment?.systems?.dataProtectionTrainingCompletedAt).toBeNull();
    });
  });

  describe('R592: Employee hierarchy uses role keys rather than job titles', () => {
    it('R592: createDefaultEmploymentRecord determines isTopOfHierarchy from managing_partner role rather than jobTitle', () => {
      const fakeTitleEmployee = createDefaultEmploymentRecord({
        person: {
          id: 'P-FAKE-TOP',
          firstName: 'Sam',
          surname: 'FakeTitle',
          jobTitle: 'Acting Managing Partner',
          roles: ['fee_earner'],
          employeeRoleId: 'employee_role.fee_earner',
          departmentId: 'DEPT-RE',
        },
        allPeople: [
          {
            id: 'P-REAL-MP',
            firstName: 'Gethin',
            surname: 'Lloyd',
            roles: ['managing_partner'],
            employeeRoleId: 'employee_role.practice_manager',
            isEmployee: true,
          } as Person,
        ],
        byId: 'P-000004',
        nowIso: '2026-11-20T10:00:00.000Z',
        primaryDomain: 'notalawfirm.example',
      });
      expect(fakeTitleEmployee.isTopOfHierarchy).toBe(false);
      expect(fakeTitleEmployee.lineManagerId).toBe('P-REAL-MP');

      const renamedMpRoleEmployee = createDefaultEmploymentRecord({
        person: {
          id: 'P-REAL-MP-2',
          firstName: 'Angharad',
          surname: 'Evans',
          jobTitle: 'Senior Executive Chair',
          roles: ['managing_partner'],
          employeeRoleId: 'employee_role.practice_manager',
          departmentId: 'DEPT-RE',
        },
        allPeople: [],
        byId: 'P-000004',
        nowIso: '2026-11-20T10:00:00.000Z',
        primaryDomain: 'notalawfirm.example',
      });
      expect(renamedMpRoleEmployee.isTopOfHierarchy).toBe(true);
      expect(renamedMpRoleEmployee.lineManagerId).toBeNull();
    });
  });
});
