import fs from 'node:fs';
import path from 'node:path';
import {
  describe,
  expect,
  it,
  beforeEach,
  vi,
} from 'vitest';
import { createSeedStore } from '../../src/seed/seedStoreBuilder';
import {
  approveTemplateVersion,
  clearPermissionRequestCache,
  resolvePermissions,
  resolveTenantFromVerifiedToken,
  TenantDocumentRepository,
  type RbacConfiguration,
} from '../src/index';
import { createDefaultEmploymentRecord } from '../../src/domain/employment';
import { getLeftRailVisibility as domainGetLeftRailVisibility } from '../../src/domain/homeConfig';
import { resolvePersonPermissionSet as domainResolvePersonPermissionSet, resolvePersonForEntraClaims as domainResolvePersonForEntraClaims } from '../../src/domain/rbac';
import { getDefaultTenantRbacConfig } from '../../src/server/rbacRuntime';
import { loadCommittedSeedStore } from '../../src/seed/seedSnapshot';
import {
  addNoteToRecord,
  createOrUpdateLink,
  createRecordFromPms,
  executeMerge,
  getClientPmsViewBundle,
  getIntakeQuoteRepository,
  getMatterPmsViewBundle,
  getMatterRepository,
  getPartyRepository,
  getPmsAdminSnapshot,
  getRegisterRepository,
  getTaskWorkflowRepository,
  linkPmsRecord,
  listFirmAuditEntriesPage,
  previewRbacOverrides,
  resetAllDemoData,
  saveOrganisationRecord,
  savePersonRecord,
  syncMatterCostsRatesFromPms,
  updateTenantRbacConfig,
} from '../../src/server/services';
import { loadHomePageData, loadShellContext } from '../../src/server/pageLoaders';
import { getFirmFinance, getMatterFinanceRows, getMyFinanceFigures } from '../../src/server/financeServices';
import { buildFeeEarnerWeeklyTime, buildFirmFinanceRollups, canUserViewFinance } from '../../src/domain/pms';
import { getTenantPmsSource } from '../../src/pms/pmsSource';
import { attentionList } from '../../src/domain/attention';
import { runAsTestActor, setTestActorSession, testTenantCtx } from '../../src/server/testSupport/auditTestSupport';
import { createSignedEntraSessionCookie, setTestEntraSessionOverride, verifySignedEntraSessionCookie } from '../../src/server/entraAuth';
import {
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  getAuditRepository,
  getPmsRepository,
  setActiveTenantConfigForTesting,
} from '../../src/platform/tenantRuntime';
import {
  anonymiseExpiredEnquiriesAction,
  flagMatterWriteOffAction,
  recordInvoiceCreditControlActionAction,
  requestMatterBillAction,
} from '../../src/app/actions';
import { isActionDenied } from '../../src/domain/actionResult';
import { getDocumentRepository } from '../../src/server/documentGenerationServices';
import { resolveMatterDefaultResponsiblePersonIds } from '../../src/domain/keyDates';
import PersonProfilePage from '../../src/app/(app)/people/[id]/page';
import EditPersonPage from '../../src/app/(app)/people/[id]/edit/page';
import OrganisationProfilePage from '../../src/app/(app)/organisations/[id]/page';
import EditOrganisationPage from '../../src/app/(app)/organisations/[id]/edit/page';
import type { Matter, Person } from '../../src/domain/types';
import { testDataResetContext } from '../../src/test/testTenantContexts';
import { makeTestPerson, createRbacAuditTracker } from './rbacTestSupport';

describe('Central Configuration-Driven RBAC (ADR-0010 .. ADR-0016)', () => {
  const rbacAuditTracker = createRbacAuditTracker();
  const auditSinceTestStart = () => rbacAuditTracker.auditSinceTestStart();
  beforeEach(() => {
    clearPermissionRequestCache();
    rbacAuditTracker.reset();
  });

  describe('S0-09: Merge repoints every reference, link de-duplication, PMS collision, document repository read-back, employee/leaver refusal, and tombstone redirects', () => {
    function setVerifiedAdminMergeSession() {
      const cfg = getActiveTenantConfiguration();
      const sessionPayload = verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId: 'P-000004',
          tenantId: cfg.tenantId,
          oid: '00000000-0000-4000-8000-000000000004',
          tid: '11111111-2222-3333-4444-000000000000',
          sub: 'P-000004',
          email: 'huw.pritchard@notalawfirm.example',
          displayName: 'Admin',
          entraRoles: ['admin'],
          mappedRoles: ['admin'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )!;
      setTestEntraSessionOverride(sessionPayload);
    }

    it('denies merge without record:merge, refuses active employees, firm staff, or leavers, and fails closed without a verified session (R271)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        const s1 = (
          await runAsTestActor('P-000001', () =>
            savePersonRecord(
              { firstName: 'Gareth', surname: 'Survivor', isEmployee: false },
              { byId: 'P-000001' },
            ),
          )
        ).person!;
        const m1 = (
          await runAsTestActor('P-000001', () =>
            savePersonRecord(
              { firstName: 'Gareth', surname: 'Duplicate', isEmployee: false },
              { byId: 'P-000001' },
            ),
          )
        ).person!;

        // 1. Denied without record:merge (fee earner P-000002 lacks record:merge)
        const deniedNoPerm = await runAsTestActor('P-000002', () =>
          executeMerge('person', s1.id, m1.id, 'P-000002'),
        );
        expect(isActionDenied(deniedNoPerm)).toBe(true);
        if (isActionDenied(deniedNoPerm)) {
          expect(deniedNoPerm.code).toBe('FORBIDDEN');
        }

        // 2. Denied when either record is an active employee (P-000002)
        const deniedActiveEmpAsMerged = await runAsTestActor('P-000004', () =>
          executeMerge('person', s1.id, 'P-000002', 'P-000004'),
        );
        expect(isActionDenied(deniedActiveEmpAsMerged)).toBe(true);
        const deniedActiveEmpAsSurvivor = await runAsTestActor('P-000004', () =>
          executeMerge('person', 'P-000002', m1.id, 'P-000004'),
        );
        expect(isActionDenied(deniedActiveEmpAsSurvivor)).toBe(true);

        // 3. Denied when a record has worksAtFirm or employment data (including a leaver)
        const ctx = testDataResetContext();
        const allPeople = await getPartyRepository().listAllPeople<Person>(ctx);
        const leaverContact = allPeople.find((p) => p.id === m1.id)!;
        leaverContact.isEmployee = false;
        leaverContact.employment = createDefaultEmploymentRecord({
          person: leaverContact,
          allPeople,
          byId: 'P-000004',
          status: 'Leaver',
          primaryDomain: 'notalawfirm.example',
        });
        await getPartyRepository().putPerson(ctx, leaverContact);
        const deniedLeaver = await runAsTestActor('P-000004', () =>
          executeMerge('person', s1.id, m1.id, 'P-000004'),
        );
        expect(isActionDenied(deniedLeaver)).toBe(true);
        if (isActionDenied(deniedLeaver)) {
          expect(deniedLeaver.code).toBe('FORBIDDEN');
        }

        // 4. R271: Without a verified Entra session for the actor, executeMerge fails closed with UNAUTHENTICATED
        leaverContact.employment = undefined;
        await getPartyRepository().putPerson(ctx, leaverContact);
        setTestEntraSessionOverride(null);
        await expect(executeMerge('person', s1.id, m1.id, 'P-000004')).rejects.toThrow(/UNAUTHENTICATED/);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('1. Matter: repoints clientId, additionalClientIds (de-duplicated), instructingContactId, billingContactId, referrerContactId, parties[].linkedRecordId, and conflictCheckRecord parties/matches (R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'MatterSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'MatterDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Matter Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Matter Duplicate Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        const ctx = testDataResetContext();
        const matter = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx))[0]!;
        matter.clientId = mergedOrg.id;
        matter.additionalClientIds = [survivorPerson.id, mergedPerson.id];
        matter.instructingContactId = mergedPerson.id;
        matter.billingContactId = mergedPerson.id;
        matter.referrerContactId = mergedPerson.id;
        matter.parties = [
          {
            id: 'MP-MERGE-1',
            name: 'Alun MatterDuplicate',
            role: 'Opponent',
            entityType: 'person',
            linkedRecordId: mergedPerson.id,
          },
          {
            id: 'MP-MERGE-2',
            name: 'Bryn Matter Duplicate Ltd',
            role: 'Other party',
            entityType: 'organisation',
            linkedRecordId: mergedOrg.id,
          },
        ];
        matter.conflictCheckRecord = {
          status: 'Cleared',
          outcomeLabel: 'Cleared by fee earner',
          declarationConfirmed: true,
          reviewerMessage: '',
          lastRunAtDisplay: '2026-11-07',
          lastRunById: 'P-000001',
          lastRunByName: 'Carys',
          parties: [
            {
              id: 'CP-1',
              name: 'Alun',
              entityType: 'person',
              role: 'Client contact',
              linkedRecordId: mergedPerson.id,
            },
            {
              id: 'CP-2',
              name: 'Bryn Dup',
              entityType: 'organisation',
              role: 'Client',
              linkedRecordId: mergedOrg.id,
            },
          ],
          matches: [
            {
              id: 'CM-1',
              partyId: 'CP-1',
              partyName: 'Alun',
              matchedRecordId: mergedPerson.id,
              matchedRecordName: 'Alun',
              matchedRecordType: 'person',
              strength: 'Exact',
              whereFound: 'Directory',
              responsiblePartnerId: null,
              responsiblePartnerName: '',
              dateLabel: '2026-11-07',
              disposition: 'same_no_conflict',
              note: 'Same contact',
            },
            {
              id: 'CM-2',
              partyId: 'CP-2',
              partyName: 'Bryn Dup',
              matchedRecordId: mergedOrg.id,
              matchedRecordName: 'Bryn Dup',
              matchedRecordType: 'organisation',
              strength: 'Exact',
              whereFound: 'Directory',
              responsiblePartnerId: null,
              responsiblePartnerName: '',
              dateLabel: '2026-11-07',
              disposition: 'same_no_conflict',
              note: 'Same org',
            },
          ],
          runs: [],
          comments: [],
        };
        await getMatterRepository().putMatter(ctx, matter, { expectedRowVersion: null });

        expect(
          isActionDenied(await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004')),
        ).toBe(false);
        expect(
          isActionDenied(await executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000004')),
        ).toBe(false);

        const updatedMatter = (await getMatterRepository().getMatterById<Matter>(ctx, matter.id))!;
        expect(updatedMatter.clientId).toBe(survivorOrg.id);
        expect(updatedMatter.additionalClientIds).toEqual([survivorPerson.id]);
        expect(updatedMatter.instructingContactId).toBe(survivorPerson.id);
        expect(updatedMatter.billingContactId).toBe(survivorPerson.id);
        expect(updatedMatter.referrerContactId).toBe(survivorPerson.id);
        expect(updatedMatter.parties.find((p) => p.id === 'MP-MERGE-1')?.linkedRecordId).toBe(
          survivorPerson.id,
        );
        expect(updatedMatter.parties.find((p) => p.id === 'MP-MERGE-2')?.linkedRecordId).toBe(
          survivorOrg.id,
        );
        expect(
          updatedMatter.conflictCheckRecord?.parties.find((p) => p.id === 'CP-1')?.linkedRecordId,
        ).toBe(survivorPerson.id);
        expect(
          updatedMatter.conflictCheckRecord?.parties.find((p) => p.id === 'CP-2')?.linkedRecordId,
        ).toBe(survivorOrg.id);
        expect(
          updatedMatter.conflictCheckRecord?.matches.find((m) => m.id === 'CM-1')?.matchedRecordId,
        ).toBe(survivorPerson.id);
        expect(
          updatedMatter.conflictCheckRecord?.matches.find((m) => m.id === 'CM-2')?.matchedRecordId,
        ).toBe(survivorOrg.id);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('2. Enquiry: repoints linkedOrganisationId, referrerPersonId, linkedPersonId, referredToOrganisationId, and conflictSnapshot conflicts/knownPeople/knownOrganisations (R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'EnqSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'EnqDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Enq Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Enq Duplicate Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        const ctx = testDataResetContext();
        const enq = (await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx))[0]!;
        enq.linkedOrganisationId = mergedOrg.id;
        enq.referredToOrganisationId = mergedOrg.id;
        enq.referrerPersonId = mergedPerson.id;
        enq.linkedPersonId = mergedPerson.id;
        enq.conflictSnapshot = {
          recordedAt: new Date().toISOString(),
          recordedById: 'P-000001',
          searchedInput: {
            firstName: 'Alun',
            lastName: 'Bryn',
            callingOnBehalfOf: 'Bryn Holdings',
            otherPartiesNamed: '',
            email: '',
            phone: '',
            postcode: '',
            addressLine1: '',
            addressLine2: '',
          },
          matchCount: 2,
          highestSeverity: 'medium',
          conflictStatus: 'Check',
          conflicts: [
            {
              recordId: mergedPerson.id,
              recordType: 'person',
              name: 'Alun',
              recordLabel: 'Person',
              queryTerm: 'Alun',
              href: `/people/${mergedPerson.id}`,
              reason: 'Name match',
              matchedFields: ['Name'],
              severity: 'medium',
              strength: 80,
              blocking: false,
            },
            {
              recordId: mergedOrg.id,
              recordType: 'organisation',
              name: 'Bryn Holdings',
              recordLabel: 'Organisation',
              queryTerm: 'Bryn',
              href: `/organisations/${mergedOrg.id}`,
              reason: 'Name match',
              matchedFields: ['Name'],
              severity: 'medium',
              strength: 80,
              blocking: false,
            },
          ],
          knownPeople: [
            { id: survivorPerson.id, formattedReasons: 'Existing' },
            { id: mergedPerson.id, formattedReasons: 'Duplicate' },
          ],
          knownOrganisations: [{ id: mergedOrg.id, formattedReasons: 'Duplicate Org' }],
        };
        await getIntakeQuoteRepository().putEnquiry(ctx, enq);

        await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004');
        await executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000004');

        const updatedEnq = (await getIntakeQuoteRepository().getEnquiryById(ctx, enq.id, { includeRestricted: true }))!;
        expect(updatedEnq.linkedOrganisationId).toBe(survivorOrg.id);
        expect(updatedEnq.referredToOrganisationId).toBe(survivorOrg.id);
        expect(updatedEnq.referrerPersonId).toBe(survivorPerson.id);
        expect(updatedEnq.linkedPersonId).toBe(survivorPerson.id);
        expect(updatedEnq.conflictSnapshot?.conflicts[0]?.recordId).toBe(survivorPerson.id);
        expect(updatedEnq.conflictSnapshot?.conflicts[0]?.href).toBe(
          `/people/${survivorPerson.id}`,
        );
        expect(updatedEnq.conflictSnapshot?.conflicts[1]?.recordId).toBe(survivorOrg.id);
        expect(updatedEnq.conflictSnapshot?.conflicts[1]?.href).toBe(
          `/organisations/${survivorOrg.id}`,
        );
        expect(updatedEnq.conflictSnapshot?.knownPeople?.map((kp: { id: string }) => kp.id)).toEqual([
          survivorPerson.id,
        ]);
        expect(updatedEnq.conflictSnapshot?.knownOrganisations?.map((ko: { id: string }) => ko.id)).toEqual([
          survivorOrg.id,
        ]);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('3. Quote: repoints linkedOrganisationId and linkedPersonId (R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'QuoteSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'QuoteDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Quote Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Quote Duplicate Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        const ctx = testDataResetContext();
        const quote = (await getIntakeQuoteRepository().listAllQuotesUnfiltered(ctx))[0]!;
        quote.linkedOrganisationId = mergedOrg.id;
        quote.linkedPersonId = mergedPerson.id;
        await getIntakeQuoteRepository().putQuote(ctx, quote);

        await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004');
        await executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000004');

        const updatedQuote = (await getIntakeQuoteRepository().getQuoteById(ctx, quote.id, { includeRestricted: true }))!;
        expect(updatedQuote.linkedOrganisationId).toBe(survivorOrg.id);
        expect(updatedQuote.linkedPersonId).toBe(survivorPerson.id);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('4. Task: repoints and de-duplicates linkedRecords[].recordId (R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'TaskSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'TaskDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Task Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Task Duplicate Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        const ctx = testDataResetContext();
        const task = (await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx))[0]!;
        task.linkedRecords = [
          { recordType: 'person', recordId: survivorPerson.id },
          { recordType: 'person', recordId: mergedPerson.id },
          { recordType: 'organisation', recordId: mergedOrg.id },
        ];
        await getTaskWorkflowRepository().putTask(ctx, task);

        await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004');
        await executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000004');

        const updatedTask = (await getTaskWorkflowRepository().getTaskById(ctx, task.id, { includeRestricted: true }))!;
        expect(updatedTask.linkedRecords).toEqual([
          { recordType: 'person', recordId: survivorPerson.id },
          { recordType: 'organisation', recordId: survivorOrg.id },
        ]);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('5. Person–organisation links (store.links): repoints non-colliding links and on collision keeps survivor link while carrying over isCurrent, primary-contact status, and dates (R273, R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'LinkSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'LinkDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Link Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const secondOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Second Counterpart Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        // Survivor has a PAST non-primary link to survivorOrg; merged record has a CURRENT primary link with earlier startDate
        await createOrUpdateLink(
          {
            personId: survivorPerson.id,
            organisationId: survivorOrg.id,
            jobTitle: 'Former Director',
            department: '',
            roleWithinOrganisation: 'Director',
            contactRoleIds: [],
            isPrimaryContact: false,
            isCurrent: false,
            startDate: '2023-01-01',
            endDate: '2024-06-30',
            contactStatusId: null,
          },
          'P-000004',
        );
        await createOrUpdateLink(
          {
            personId: mergedPerson.id,
            organisationId: survivorOrg.id,
            jobTitle: 'Current Managing Director',
            department: 'Board',
            roleWithinOrganisation: 'Director',
            contactRoleIds: [],
            isPrimaryContact: true,
            isCurrent: true,
            startDate: '2021-03-15',
            endDate: null,
            contactStatusId: null,
          },
          'P-000004',
        );
        await createOrUpdateLink(
          {
            personId: mergedPerson.id,
            organisationId: secondOrg.id,
            jobTitle: 'Advisor',
            department: '',
            roleWithinOrganisation: 'Advisor',
            contactRoleIds: [],
            isPrimaryContact: false,
            isCurrent: true,
            startDate: '2025-01-01',
            endDate: null,
            contactStatusId: null,
          },
          'P-000004',
        );

        await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004');

        const updatedLinks = await getPartyRepository().listAllLinks<import('@/domain/types').PersonOrganisationLink>(
          testDataResetContext(),
        );
        expect(updatedLinks.some((l) => l.personId === mergedPerson.id)).toBe(false);
        const collidingLinks = updatedLinks.filter(
          (l) => l.personId === survivorPerson.id && l.organisationId === survivorOrg.id,
        );
        expect(collidingLinks).toHaveLength(1);
        expect(collidingLinks[0]?.isCurrent).toBe(true);
        expect(collidingLinks[0]?.isPrimaryContact).toBe(true);
        expect(collidingLinks[0]?.startDate).toBe('2021-03-15');
        expect(collidingLinks[0]?.endDate).toBeNull();
        expect(
          updatedLinks.some(
            (l) => l.personId === survivorPerson.id && l.organisationId === secondOrg.id,
          ),
        ).toBe(true);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('6. Organisation: repoints parentOrganisationId on subsidiaries while leaving relationshipPartnerId unchanged (R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorOrg = (await saveOrganisationRecord(
          {
            legalName: 'Bryn Parent Survivor Ltd',
            relationshipPartnerId: 'P-000001',
          },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          {
            legalName: 'Bryn Parent Duplicate Ltd',
            relationshipPartnerId: 'P-000003',
          },
          { byId: 'P-000004' },
        )).organisation!;
        const childOrg = (await saveOrganisationRecord(
          {
            legalName: 'Bryn Subsidiary Ltd',
            parentOrganisationId: mergedOrg.id,
          },
          { byId: 'P-000004' },
        )).organisation!;

        await executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000004');

        const updatedOrgs = await getPartyRepository().listAllOrganisations<import('@/domain/types').Organisation>(
          testDataResetContext(),
        );
        const updatedChildOrg = updatedOrgs.find((o) => o.id === childOrg.id)!;
        expect(updatedChildOrg.parentOrganisationId).toBe(survivorOrg.id);
        const updatedSurvivorOrg = updatedOrgs.find((o) => o.id === survivorOrg.id)!;
        expect(updatedSurvivorOrg.relationshipPartnerId).toBe('P-000001');
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('7. PMS links (store.pmsLinks): repoints non-colliding links and on collision keeps survivor link, records pmsLinkConflicts, and writes audit entry (R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'PmsSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'PmsDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Pms Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Pms Duplicate Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        await linkPmsRecord('person', mergedPerson.id, 'PMS-PER-MERGED', 'P-000004');
        await linkPmsRecord('organisation', survivorOrg.id, 'PMS-ORG-SURV', 'P-000004');
        await linkPmsRecord('organisation', mergedOrg.id, 'PMS-ORG-MERG', 'P-000004');

        await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004');
        const orgMergeHistory = await executeMerge(
          'organisation',
          survivorOrg.id,
          mergedOrg.id,
          'P-000004',
        );

        const updatedPmsLinks = await getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(
          testDataResetContext(),
        );
        const personPmsLinks = updatedPmsLinks.filter(
          (l) =>
            l.entityType === 'person' &&
            (l.onesquaredId === survivorPerson.id || l.onesquaredId === mergedPerson.id),
        );
        expect(personPmsLinks).toHaveLength(1);
        expect(personPmsLinks[0]?.onesquaredId).toBe(survivorPerson.id);
        expect(personPmsLinks[0]?.pmsCode).toBe('PMS-PER-MERGED');

        const orgPmsLinks = updatedPmsLinks.filter(
          (l) =>
            l.entityType === 'organisation' &&
            (l.onesquaredId === survivorOrg.id || l.onesquaredId === mergedOrg.id),
        );
        expect(orgPmsLinks).toHaveLength(1);
        expect(orgPmsLinks[0]?.onesquaredId).toBe(survivorOrg.id);
        expect(orgPmsLinks[0]?.pmsCode).toBe('PMS-ORG-SURV');
        expect(orgMergeHistory.pmsLinkConflicts).toEqual([
          { keptPmsCode: 'PMS-ORG-SURV', discardedPmsCode: 'PMS-ORG-MERG' },
        ]);
        expect(
          (await auditSinceTestStart()).some(
            (a) =>
              a.recordId === survivorOrg.id &&
              a.action === 'merge' &&
              a.field === 'PMS link conflict' &&
              a.oldValue === 'PMS-ORG-MERG' &&
              a.newValue === 'PMS-ORG-SURV',
          ),
        ).toBe(true);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('8. Generated documents and documentLinks: repoints primaryClientId, recipientPartyId, and documentLinks in both store and TenantDocumentRepository (R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'DocSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'DocDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Doc Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Doc Duplicate Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        const store = loadCommittedSeedStore();
        const resetCtx = testDataResetContext();
        const matter = (await getMatterRepository().listAllMattersUnfiltered<Matter>(resetCtx))[0]!;
        const tenantCfg = getActiveTenantConfiguration();
        const repo = getDocumentRepository();
        const adminActor = (await getPartyRepository().getPersonById<Person>(resetCtx, 'P-000004'))!;
        const ctx = resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: adminActor.id,
            tenantId: tenantCfg.tenantId,
            email: adminActor.emails[0]?.address ?? 'admin@notalawfirm.example',
            name: 'Admin User',
            roles: ['admin'],
            entraObjectId: adminActor.entraObjectId ?? '00000000-0000-4000-8000-000000000004',
            mfaVerified: true,
          },
          hostingMode: tenantCfg.hostingMode,
          environment: tenantCfg.environment,
          correlationId: 'test-s0-09-doc-repo',
        });

        const docRecord = {
          id: 'DOC-S009-1',
          tenantId: ctx.tenantId,
          title: 'Client Care Letter',
          fileName: 'ccl.docx',
          documentType: 'letter',
          outputFormat: 'docx' as const,
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 1024,
          fileSha256: 'abc123',
          templateId: 'TPL-1',
          templateName: 'CCL',
          templateVersionId: 'TPLV-1',
          templateVersionNumber: 1,
          storageProvider: 'local-fs' as const,
          storageKey: 'blob-s009-1',
          generatedByUserId: 'P-000004',
          generatedAt: new Date().toISOString(),
          primaryMatterId: matter.id,
          primaryClientId: mergedOrg.id,
          recipientPartyId: mergedPerson.id,
          isDeleted: false,
        };
        const docLinkPerson = {
          id: 'DL-S009-PER',
          tenantId: ctx.tenantId,
          documentId: docRecord.id,
          entityType: 'person' as const,
          entityId: mergedPerson.id,
          linkRole: 'recipient_party' as const,
          createdAt: new Date().toISOString(),
        };
        const docLinkOrg = {
          id: 'DL-S009-ORG',
          tenantId: ctx.tenantId,
          documentId: docRecord.id,
          entityType: 'organisation' as const,
          entityId: mergedOrg.id,
          linkRole: 'primary_client' as const,
          createdAt: new Date().toISOString(),
        };
        store.documents = [...(store.documents ?? []), { ...docRecord }];
        store.documentLinks = [
          ...(store.documentLinks ?? []),
          { ...docLinkPerson },
          { ...docLinkOrg },
        ];
        await repo.putDocument(ctx, docRecord);
        await repo.putDocumentLink(ctx, docLinkPerson);
        await repo.putDocumentLink(ctx, docLinkOrg);

        await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004');
        await executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000004');

        const storeDoc = (await repo.getDocumentById(ctx, docRecord.id))!;
        expect(storeDoc.primaryClientId).toBe(survivorOrg.id);
        expect(storeDoc.recipientPartyId).toBe(survivorPerson.id);
        expect(
          (await repo.listLinksForDocument(ctx, docRecord.id)).some(
            (l) => l.entityId === mergedPerson.id || l.entityId === mergedOrg.id,
          ),
        ).toBe(false);

        const docsForSurvivorPerson = await repo.listDocumentsForEntity(
          ctx,
          'person',
          survivorPerson.id,
        );
        expect(docsForSurvivorPerson.map((d) => d.id)).toContain(docRecord.id);
        expect(await repo.listDocumentsForEntity(ctx, 'person', mergedPerson.id)).toHaveLength(0);

        const docsForSurvivorOrg = await repo.listDocumentsForEntity(
          ctx,
          'organisation',
          survivorOrg.id,
        );
        expect(docsForSurvivorOrg.map((d) => d.id)).toContain(docRecord.id);
        expect(await repo.listDocumentsForEntity(ctx, 'organisation', mergedOrg.id)).toHaveLength(0);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('9. Notes, Person.createdFromEnquiryId, recentlyViewed, notifications, and untouched pre-existing audit recordIds (R275)', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'MiscSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'MiscDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Misc Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          { legalName: 'Bryn Misc Duplicate Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();
        const storeMergedPerson = (await getPartyRepository().getPersonById<Person>(ctx, mergedPerson.id))!;
        storeMergedPerson.createdFromEnquiryId = 'ENQ-ORIGIN-99';
        await getPartyRepository().putPerson(ctx, storeMergedPerson);

        await addNoteToRecord('person', mergedPerson.id, 'Merged person note', 'P-000004');
        await getTaskWorkflowRepository().putRecentlyViewedForUser(ctx, 'P-000001', [
          mergedPerson.id,
          survivorPerson.id,
          mergedOrg.id,
        ]);
        await getTaskWorkflowRepository().putNotification(ctx, {
          id: 'NTF-MERGE-1',
          recipientId: 'P-000001',
          kind: 'enquiry_assigned',
          title: 'Follow up with Alun',
          detail: 'Call client',
          href: `/people/${mergedPerson.id}`,
          recordId: mergedPerson.id,
          createdAt: new Date().toISOString(),
          read: false,
          byId: 'P-000004',
        });

        const preMergeAuditIdsForMergedPerson = (await auditSinceTestStart())
          .filter((a) => a.recordId === mergedPerson.id)
          .map((a) => a.id);
        expect(preMergeAuditIdsForMergedPerson.length).toBeGreaterThan(0);

        await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004');
        await executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000004');

        const updatedNotes = await getPartyRepository().listAllNotes<import('@/domain/types').Note>(ctx);
        const updatedPeople = await getPartyRepository().listAllPeople<Person>(ctx);
        expect(
          updatedNotes.some(
            (n) =>
              n.recordId === survivorPerson.id &&
              n.mergedFromId === mergedPerson.id &&
              n.text === 'Merged person note',
          ),
        ).toBe(true);
        const updatedSurvivorPerson = updatedPeople.find(
          (p) => p.id === survivorPerson.id,
        )!;
        const updatedMergedPerson = updatedPeople.find((p) => p.id === mergedPerson.id)!;
        expect(updatedSurvivorPerson.createdFromEnquiryId).toBe('ENQ-ORIGIN-99');
        expect(updatedMergedPerson.createdFromEnquiryId).toBeNull();
        expect(updatedMergedPerson.mergedIntoId).toBe(survivorPerson.id);

        const updatedRv = await getTaskWorkflowRepository().getRecentlyViewedMap(ctx);
        expect(updatedRv['P-000001']).toEqual([
          survivorPerson.id,
          survivorOrg.id,
        ]);
        const updatedNotif = (await getTaskWorkflowRepository().getNotificationById(ctx, 'NTF-MERGE-1'))!;
        expect(updatedNotif.recordId).toBe(survivorPerson.id);
        expect(updatedNotif.href).toBe(`/people/${survivorPerson.id}`);

        const postMergeMergedPersonAudit = await auditSinceTestStart();
        for (const auditId of preMergeAuditIdsForMergedPerson) {
          const entry = postMergeMergedPersonAudit.find((a) => a.id === auditId)!;
          expect(entry.recordId).toBe(mergedPerson.id);
        }
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('9b. R515: Repoints register_records person_id, organisation_id, and field_values_json party references inside executeMergeInTransaction', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Seren', surname: 'RegSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Seren', surname: 'RegDuplicate', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const survivorOrg = (await saveOrganisationRecord(
          { legalName: 'Cwmni Register Survivor Ltd' },
          { byId: 'P-000004' },
        )).organisation!;
        const mergedOrg = (await saveOrganisationRecord(
          { legalName: 'Cwmni Register Duplicate Ltd' },
          { byId: 'P-000004' },
        )).organisation!;

        const ctx = testDataResetContext();
        const regRepo = getRegisterRepository();
        const regIdPersonOnly = 'REG-R515-MERGE-1';
        const regIdOrgOnly = 'REG-R515-MERGE-2';
        const regIdJsonNested = 'REG-R515-MERGE-3';
        await regRepo.createRegisterRecord(
          ctx,
          {
            id: regIdPersonOnly,
            registerTypeKey: 'complaint',
            reference: 'CMP-R515-1',
            title: 'Complaint tied to merged person column only',
            status: 'open',
            matterId: null,
            enquiryId: null,
            personId: mergedPerson.id,
            organisationId: null,
            ownerId: 'P-000001',
            assignedApproverId: null,
            dueAt: null,
            reviewAt: null,
            reminderScheduleDays: [],
            fieldValues: {},
            createdById: 'P-000004',
          },
          { recordInitialTransition: false },
        );
        await regRepo.createRegisterRecord(
          ctx,
          {
            id: regIdOrgOnly,
            registerTypeKey: 'complaint',
            reference: 'CMP-R515-2',
            title: 'Complaint tied to merged organisation column only',
            status: 'open',
            matterId: null,
            enquiryId: null,
            personId: null,
            organisationId: mergedOrg.id,
            ownerId: 'P-000001',
            assignedApproverId: null,
            dueAt: null,
            reviewAt: null,
            reminderScheduleDays: [],
            fieldValues: {},
            createdById: 'P-000004',
          },
          { recordInitialTransition: false },
        );
        await regRepo.createRegisterRecord(
          ctx,
          {
            id: regIdJsonNested,
            registerTypeKey: 'complaint',
            reference: 'CMP-R515-3',
            title: 'Complaint tied to field_values_json flat and nested id references',
            status: 'open',
            matterId: null,
            enquiryId: null,
            personId: null,
            organisationId: null,
            ownerId: 'P-000001',
            assignedApproverId: null,
            dueAt: null,
            reviewAt: null,
            reminderScheduleDays: [],
            fieldValues: {
              complainantPersonId: mergedPerson.id,
              relatedOrganisationId: mergedOrg.id,
              nestedParty: { id: mergedPerson.id, label: 'Nested Person' },
              nestedOrgList: [{ id: mergedOrg.id }],
            },
            createdById: 'P-000004',
          },
          { recordInitialTransition: false },
        );

        const initialPersonReg = await regRepo.getRegisterRecordById(ctx, regIdPersonOnly, {
          includeRestricted: true,
        });
        const initialOrgReg = await regRepo.getRegisterRecordById(ctx, regIdOrgOnly, {
          includeRestricted: true,
        });
        const initialJsonReg = await regRepo.getRegisterRecordById(ctx, regIdJsonNested, {
          includeRestricted: true,
        });
        expect(initialPersonReg?.rowVersion).toBe(1);
        expect(initialOrgReg?.rowVersion).toBe(1);
        expect(initialJsonReg?.rowVersion).toBe(1);

        await executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004');
        await executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000004');

        const updatedPersonReg = await regRepo.getRegisterRecordById(ctx, regIdPersonOnly, {
          includeRestricted: true,
        });
        const updatedOrgReg = await regRepo.getRegisterRecordById(ctx, regIdOrgOnly, {
          includeRestricted: true,
        });
        const updatedJsonReg = await regRepo.getRegisterRecordById(ctx, regIdJsonNested, {
          includeRestricted: true,
        });
        expect(updatedPersonReg).not.toBeNull();
        expect(updatedPersonReg!.personId).toBe(survivorPerson.id);
        expect(updatedPersonReg!.rowVersion).toBeGreaterThan(1);

        expect(updatedOrgReg).not.toBeNull();
        expect(updatedOrgReg!.organisationId).toBe(survivorOrg.id);
        expect(updatedOrgReg!.rowVersion).toBeGreaterThan(1);

        expect(updatedJsonReg).not.toBeNull();
        expect(updatedJsonReg!.fieldValues.complainantPersonId).toBe(survivorPerson.id);
        expect(updatedJsonReg!.fieldValues.relatedOrganisationId).toBe(survivorOrg.id);
        // R565: nested { id: <mergedId> } values inside field_values_json are repointed too
        expect(updatedJsonReg!.fieldValues.nestedParty).toEqual({
          id: survivorPerson.id,
          label: 'Nested Person',
        });
        expect(updatedJsonReg!.fieldValues.nestedOrgList).toEqual([
          { id: survivorOrg.id },
        ]);
        expect(updatedJsonReg!.rowVersion).toBeGreaterThan(1);

        // R551: a stale save using pre-merge expectedRowVersion=1 is rejected across all three UPDATE paths
        for (const staleId of [regIdPersonOnly, regIdOrgOnly, regIdJsonNested]) {
          await expect(
            regRepo.updateRegisterRecordDetails(ctx, {
              recordId: staleId,
              expectedRowVersion: 1,
              title: 'Stale pre-merge overwrite attempt',
              updatedById: 'P-000004',
              fieldValues: { complainantPersonId: mergedPerson.id },
            }),
          ).rejects.toThrow(/modified concurrently/);
        }
        const persistedJsonReg = await regRepo.getRegisterRecordById(ctx, regIdJsonNested, {
          includeRestricted: true,
        });
        expect(persistedJsonReg!.fieldValues.complainantPersonId).toBe(survivorPerson.id);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('10. Atomic rollback (R272, R282, R296, R406): rolls back PostgreSQL TenantDocumentRepository and all entity tables when audit append fails during executeMerge', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const repo = getDocumentRepository();
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'RollbackSurvivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'RollbackMerged', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;

        const resetCtx = testDataResetContext();
        const matter = (await getMatterRepository().listAllMattersUnfiltered<Matter>(resetCtx))[0]!;
        matter.instructingContactId = mergedPerson.id;
        await getMatterRepository().putMatter(resetCtx, matter, { expectedRowVersion: null });
        const enq = (await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(resetCtx))[0]!;
        enq.linkedPersonId = mergedPerson.id;
        await getIntakeQuoteRepository().putEnquiry(resetCtx, enq);

        const tenantCfg = getActiveTenantConfiguration();
        const adminActor = (await getPartyRepository().getPersonById<Person>(resetCtx, 'P-000004'))!;
        const ctx = resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: adminActor.id,
            tenantId: tenantCfg.tenantId,
            email: adminActor.emails[0]?.address ?? 'admin@notalawfirm.example',
            name: 'Admin User',
            roles: ['admin'],
            entraObjectId: adminActor.entraObjectId ?? '00000000-0000-4000-8000-000000000004',
            mfaVerified: true,
          },
          hostingMode: tenantCfg.hostingMode,
          environment: tenantCfg.environment,
          correlationId: 'test-s0-09-r282',
        });

        const doc1 = {
          id: 'DOC-R282-1',
          tenantId: ctx.tenantId,
          title: 'First Document',
          fileName: 'doc1.docx',
          documentType: 'letter',
          outputFormat: 'docx' as const,
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 512,
          fileSha256: 'sha-r282-1',
          templateId: 'TPL-1',
          templateName: 'CCL',
          templateVersionId: 'TPLV-1',
          templateVersionNumber: 1,
          storageProvider: 'local-fs' as const,
          storageKey: 'blob-r282-1',
          generatedByUserId: 'P-000004',
          generatedAt: new Date().toISOString(),
          primaryMatterId: matter.id,
          primaryClientId: mergedPerson.id,
          recipientPartyId: mergedPerson.id,
          isDeleted: false,
        };
        const doc2 = {
          ...doc1,
          id: 'DOC-R282-2',
          title: 'Second Document',
          fileName: 'doc2.docx',
          storageKey: 'blob-r282-2',
        };
        const link1 = {
          id: 'DL-R282-1',
          tenantId: ctx.tenantId,
          documentId: doc1.id,
          entityType: 'person' as const,
          entityId: mergedPerson.id,
          linkRole: 'recipient_party' as const,
          createdAt: new Date().toISOString(),
        };
        await repo.putDocument(ctx, doc1);
        await repo.putDocument(ctx, doc2);
        await repo.putDocumentLink(ctx, link1);

        // Force post-PG audit step to fail AFTER PostgreSQL repointMergedEntityWithDelta and partyRepo merge have run
        const appendAuditSpy = vi
          .spyOn(getAuditRepository(), 'appendAuditEntries')
          .mockRejectedValueOnce(new Error('SIMULATED_POST_PG_SAVE_STORE_FAILURE'));

        try {
          await expect(
            executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004'),
          ).rejects.toThrow(/SIMULATED_POST_PG_SAVE_STORE_FAILURE/);
        } finally {
          appendAuditSpy.mockRestore();
        }

        // PostgreSQL documents and links are rolled back to their pre-merge state
        expect((await repo.getDocumentById(ctx, doc1.id))?.primaryClientId).toBe(mergedPerson.id);
        expect((await repo.getDocumentById(ctx, doc1.id))?.recipientPartyId).toBe(mergedPerson.id);
        expect((await repo.getDocumentById(ctx, doc2.id))?.primaryClientId).toBe(mergedPerson.id);
        expect(
          (await repo.listDocumentsForEntity(ctx, 'person', mergedPerson.id)).map((d) => d.id),
        ).toEqual(expect.arrayContaining([doc1.id, doc2.id]));
        const survivorRepoDocIds = (
          await repo.listDocumentsForEntity(ctx, 'person', survivorPerson.id)
        ).map((d) => d.id);
        expect(survivorRepoDocIds).not.toContain(doc1.id);
        expect(survivorRepoDocIds).not.toContain(doc2.id);

        expect(
          (await getMatterRepository().getMatterById<Matter>(ctx, matter.id))?.instructingContactId,
        ).toBe(mergedPerson.id);
        expect(
          (await getIntakeQuoteRepository().getEnquiryById(ctx, enq.id, { includeRestricted: true }))?.linkedPersonId,
        ).toBe(mergedPerson.id);
        expect(
          (await getPartyRepository().getPersonById<Person>(ctx, mergedPerson.id))?.mergedIntoId,
        ).toBeNull();
        expect(await getPartyRepository().listAllMergeHistory(ctx)).toHaveLength(0);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('10b. Atomic rollback Case 2 (R272, R282, R296): rolls back PostgreSQL state when repointMergedEntityWithDelta throws', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const repo = getDocumentRepository();
      const origRepoint = repo.repointMergedEntityWithDelta.bind(repo);
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'RollbackSurvivorCase2', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'RollbackMergedCase2', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;

        const ctx = testDataResetContext();
        const matter = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx))[0]!;
        matter.instructingContactId = mergedPerson.id;
        await getMatterRepository().putMatter(ctx, matter, { expectedRowVersion: null });
        const enq = (await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx))[0]!;
        enq.linkedPersonId = mergedPerson.id;
        await getIntakeQuoteRepository().putEnquiry(ctx, enq);

        repo.repointMergedEntityWithDelta = async () => {
          throw new Error('SIMULATED_PRE_SAVE_DOC_STEP_FAILURE');
        };
        await expect(
          executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004'),
        ).rejects.toThrow(/SIMULATED_PRE_SAVE_DOC_STEP_FAILURE/);
        repo.repointMergedEntityWithDelta = origRepoint;

        expect(
          (await getMatterRepository().getMatterById<Matter>(ctx, matter.id))?.instructingContactId,
        ).toBe(mergedPerson.id);
        expect(
          (await getIntakeQuoteRepository().getEnquiryById(ctx, enq.id, { includeRestricted: true }))?.linkedPersonId,
        ).toBe(mergedPerson.id);
        expect(
          (await getPartyRepository().getPersonById<Person>(ctx, mergedPerson.id))?.mergedIntoId,
        ).toBeNull();
        expect(await getPartyRepository().listAllMergeHistory(ctx)).toHaveLength(0);
      } finally {
        repo.repointMergedEntityWithDelta = origRepoint;
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('10c. Atomic rollback Case 3 (R309): when appendAuditEntries throws during executeMerge, logs rollback failure with correlationId and tenantId only and rethrows the original error', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        setVerifiedAdminMergeSession();
        const survivorPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'RollbackSurvivorCase3', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mergedPerson = (await savePersonRecord(
          { firstName: 'Alun', surname: 'RollbackMergedCase3', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;

        const ctx = testDataResetContext();
        const enq = (await getIntakeQuoteRepository().listAllEnquiriesUnfiltered(ctx))[0]!;
        enq.linkedPersonId = mergedPerson.id;
        await getIntakeQuoteRepository().putEnquiry(ctx, enq);
        await linkPmsRecord('person', mergedPerson.id, 'PMS-R309', 'P-000004');

        let saveAttempts = 0;
        const appendAuditSpy = vi
          .spyOn(getAuditRepository(), 'appendAuditEntries')
          .mockImplementationOnce(async () => {
            saveAttempts += 1;
            throw new Error('SIMULATED_FIRST_SAVE_STORE_FAILURE');
          });

        try {
          await expect(executeMerge('person', survivorPerson.id, mergedPerson.id, 'P-000004')).rejects.toThrow('SIMULATED_FIRST_SAVE_STORE_FAILURE');
        } finally {
          appendAuditSpy.mockRestore();
        }
        expect(saveAttempts).toBe(1);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const loggedArg = String(errorSpy.mock.calls[0]?.[0] ?? '');
        const parsedLog = JSON.parse(loggedArg) as {
          level?: string;
          event?: string;
          correlationId?: string;
          tenantId?: string;
        };
        expect(parsedLog.level).toBe('error');
        expect(parsedLog.event).toBe('merge.rollback_save_failed');
        expect(parsedLog.correlationId).toBeTruthy();
        expect(parsedLog.tenantId).toBe('not-a-law-firm');
        expect(loggedArg).not.toContain('RollbackSurvivorCase3');
        expect(loggedArg).not.toContain('RollbackMergedCase3');
        expect(loggedArg).not.toContain('SIMULATED_');
      } finally {
        errorSpy.mockRestore();
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('redirects merged person and organisation tombstone pages and edit pages to the survivor', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        setVerifiedAdminMergeSession();
        const sPerson = (await savePersonRecord(
          { firstName: 'Nia', surname: 'Survivor', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        const mPerson = (await savePersonRecord(
          { firstName: 'Nia', surname: 'Merged', isEmployee: false },
          { byId: 'P-000004' },
        )).person!;
        await executeMerge('person', sPerson.id, mPerson.id, 'P-000004');

        const sOrg = (await saveOrganisationRecord(
          { legalName: 'Nia Survivor Co' },
          { byId: 'P-000004' },
        )).organisation!;
        const mOrg = (await saveOrganisationRecord(
          { legalName: 'Nia Merged Co' },
          { byId: 'P-000004' },
        )).organisation!;
        await executeMerge('organisation', sOrg.id, mOrg.id, 'P-000004');

        const captureRedirect = async (fn: () => Promise<unknown>): Promise<string> => {
          try {
            await fn();
            return '';
          } catch (err) {
            const digest = (err as { digest?: string })?.digest ?? '';
            return digest || (err instanceof Error ? err.message : String(err));
          }
        };

        const personViewRedirect = await captureRedirect(() =>
          PersonProfilePage({
            params: Promise.resolve({ id: mPerson.id }),
            searchParams: Promise.resolve({}),
          }),
        );
        expect(personViewRedirect).toContain(
          `/people/${sPerson.id}?mergedFrom=${mPerson.id}`,
        );

        const personEditRedirect = await captureRedirect(() =>
          EditPersonPage({
            params: Promise.resolve({ id: mPerson.id }),
          }),
        );
        expect(personEditRedirect).toContain(`/people/${sPerson.id}/edit`);

        const orgViewRedirect = await captureRedirect(() =>
          OrganisationProfilePage({
            params: Promise.resolve({ id: mOrg.id }),
            searchParams: Promise.resolve({}),
          }),
        );
        expect(orgViewRedirect).toContain(
          `/organisations/${sOrg.id}?mergedFrom=${mOrg.id}`,
        );

        const orgEditRedirect = await captureRedirect(() =>
          EditOrganisationPage({
            params: Promise.resolve({ id: mOrg.id }),
          }),
        );
        expect(orgEditRedirect).toContain(`/organisations/${sOrg.id}/edit`);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });
  });

  describe('Slice S0-10: Finance data delivery and credit-control permission gating (ADR 0029)', () => {
    const REMOVED_SNAPSHOT_FINANCE_KEYS = [
      'canViewFinance',
      'pmsExtractInfo',
      'pmsLinks',
      'pmsSummaryByMatterId',
      'pmsSummaryByClientId',
      'allMatterFins',
      'allClientFins',
      'allFeeEarnerPerformance',
      'myFeeEarnerFigures',
      'myWeeklyTime',
      'pmsAgedDebt',
      'pmsInvoices',
      'pmsMonthlyFeesBilled',
      'pmsCashReceived',
      'pmsDepartmentFinancials',
      'pmsAllDisbursements',
      'pmsClientAccountByMatterCode',
    ] as const;

    it('1. loadShellContext & loadHomePageData for any role contain none of the removed finance fields and expose capabilities only', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const roleTestUsers = [
        {
          id: 'P-000001',
          expected: { canViewFirm: true, canViewMatter: true, canCreditControl: true },
        },
        {
          id: 'P-000002',
          expected: { canViewFirm: false, canViewMatter: true, canCreditControl: false },
        },
        {
          id: 'P-000004',
          expected: { canViewFirm: true, canViewMatter: true, canCreditControl: true },
        },
        {
          id: 'P-000006',
          expected: { canViewFirm: false, canViewMatter: true, canCreditControl: false },
        },
        {
          id: 'P-000009',
          expected: { canViewFirm: true, canViewMatter: true, canCreditControl: true },
        },
        {
          id: 'P-000010',
          expected: { canViewFirm: false, canViewMatter: false, canCreditControl: false },
        },
      ];

      for (const { id, expected } of roleTestUsers) {
        const [shell, home] = await runAsTestActor(id, () =>
          Promise.all([loadShellContext(id), loadHomePageData(id)]),
        );
        for (const removedKey of REMOVED_SNAPSHOT_FINANCE_KEYS) {
          expect(
            removedKey in (shell as unknown as Record<string, unknown>),
            `Expected ${removedKey} to be absent from loadShellContext(${id})`,
          ).toBe(false);
          expect(
            removedKey in (home as unknown as Record<string, unknown>),
            `Expected ${removedKey} to be absent from loadHomePageData(${id})`,
          ).toBe(false);
        }
        expect(shell.finance).toEqual(expected);
      }

      // Verify leftRailVisibility does not widen finance capabilities for a risk/compliance user without finance permissions
      const ctx = testDataResetContext();
      const riskPerson = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000003'))!;
      riskPerson.permissionOverrides = {
        grant: ['risk:view'],
        revoke: ['finance:view', 'finance:view_matter', 'finance:credit_control'],
      };
      await getPartyRepository().putPerson(ctx, riskPerson);
      const riskShell = await runAsTestActor('P-000003', () => loadShellContext('P-000003'));
      expect(riskShell.finance).toEqual({
        canViewFirm: false,
        canViewMatter: false,
        canCreditControl: false,
      });
    });

    it('2. canUserViewFinance(null) is false and attentionList hides PMS financial alerts by default or without capability', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      const home = await runAsTestActor('P-000001', () => loadHomePageData('P-000001'));
      expect(canUserViewFinance(null, home.shell.teams, home.shell.values)).toBe(false);
      expect(canUserViewFinance(undefined, home.shell.teams, home.shell.values)).toBe(false);

      const rowsRes = await getMatterFinanceRows('P-000001');
      expect(isActionDenied(rowsRes)).toBe(false);
      if (isActionDenied(rowsRes)) return;

      const allRecords = [...home.people, ...home.organisations];
      const today = new Date('2026-10-16T10:00:00Z');
      const itemsDefault = attentionList(allRecords, home.shell.values, today, {
        tasks: home.tasks,
        enquiries: home.enquiries,
        teams: home.shell.teams,
        matters: home.matters,
        pmsSummaryByMatterId: rowsRes.pmsSummaryByMatterId,
      });
      expect(itemsDefault.some((i) => i.kind.startsWith('pms_'))).toBe(false);

      // Support staff / enquiries coordinator shell attention list has no PMS financial alerts
      const supportShell = await runAsTestActor('P-000010', () => loadShellContext('P-000010'));
      expect(
        supportShell.attention.some((i) => i.kind.startsWith('pms_')),
      ).toBe(false);
    });

    it('3. each finance loader returns FORBIDDEN when its permission key is removed and returns data when granted, and fee earner gets FORBIDDEN from getFirmFinance', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        const ctx = testTenantCtx('P-000001');
        const partyRepo = getPartyRepository();
        const partner = (await partyRepo.getPersonById<import('@/domain/types').Person>(ctx, 'P-000001'))!;

        // Positive controls with partner (holds finance:view_matter and finance:view)
        const okRows = await getMatterFinanceRows('P-000001');
        expect(isActionDenied(okRows)).toBe(false);
        if (!isActionDenied(okRows)) {
          expect(okRows.allMatterFins.length).toBeGreaterThan(0);
        }

        const okMine = await getMyFinanceFigures('P-000001');
        expect(isActionDenied(okMine)).toBe(false);
        if (!isActionDenied(okMine)) {
          expect(okMine.myFeeEarnerFigures).not.toBeNull();
        }

        const okFirm = await getFirmFinance('P-000001');
        expect(isActionDenied(okFirm)).toBe(false);
        if (!isActionDenied(okFirm)) {
          expect(okFirm.allFeeEarnerPerformance.length).toBeGreaterThan(0);
        }

        const okMatterBundle = await getMatterPmsViewBundle('M-000001', 'P-000001');
        expect(isActionDenied(okMatterBundle)).toBe(false);

        const okClientBundle = await getClientPmsViewBundle('organisation', 'O-000001', 'P-000001');
        expect(isActionDenied(okClientBundle)).toBe(false);

        // Revoke finance:view_matter on partner and assert FORBIDDEN on the 4 matter-level loaders
        partner.permissionOverrides = {
          grant: [],
          revoke: ['finance:view_matter'],
        };
        await partyRepo.putPerson(ctx, partner);

        const deniedRows = await getMatterFinanceRows('P-000001');
        expect(isActionDenied(deniedRows)).toBe(true);
        if (isActionDenied(deniedRows)) {
          expect(deniedRows.code).toBe('FORBIDDEN');
          expect(deniedRows.message).toContain('finance:view_matter');
        }

        const deniedMine = await getMyFinanceFigures('P-000001');
        expect(isActionDenied(deniedMine)).toBe(true);
        if (isActionDenied(deniedMine)) {
          expect(deniedMine.code).toBe('FORBIDDEN');
          expect(deniedMine.message).toContain('finance:view_matter');
        }

        const deniedMatterBundle = await getMatterPmsViewBundle('M-000001', 'P-000001');
        expect(isActionDenied(deniedMatterBundle)).toBe(true);
        if (isActionDenied(deniedMatterBundle)) {
          expect(deniedMatterBundle.code).toBe('FORBIDDEN');
          expect(deniedMatterBundle.message).toContain('finance:view_matter');
        }

        const deniedClientBundle = await getClientPmsViewBundle('organisation', 'O-000001', 'P-000001');
        expect(isActionDenied(deniedClientBundle)).toBe(true);
        if (isActionDenied(deniedClientBundle)) {
          expect(deniedClientBundle.code).toBe('FORBIDDEN');
          expect(deniedClientBundle.message).toContain('finance:view_matter');
        }

        // Revoke finance:view on partner and assert FORBIDDEN on getFirmFinance
        partner.permissionOverrides = {
          grant: [],
          revoke: ['finance:view'],
        };
        await partyRepo.putPerson(ctx, partner);
        const deniedFirm = await getFirmFinance('P-000001');
        expect(isActionDenied(deniedFirm)).toBe(true);
        if (isActionDenied(deniedFirm)) {
          expect(deniedFirm.code).toBe('FORBIDDEN');
          expect(deniedFirm.message).toContain('finance:view');
        }

        partner.permissionOverrides = undefined;
        await partyRepo.putPerson(ctx, partner);

        // Fee earner (P-000002, holds finance:view_matter only) gets own figures and matter rows, and FORBIDDEN from getFirmFinance
        const feRows = await getMatterFinanceRows('P-000002');
        expect(isActionDenied(feRows)).toBe(false);
        if (!isActionDenied(feRows)) {
          expect(feRows.allMatterFins.length).toBeGreaterThan(0);
        }

        const feMine = await getMyFinanceFigures('P-000002');
        expect(isActionDenied(feMine)).toBe(false);
        if (!isActionDenied(feMine)) {
          expect(feMine.myFeeEarnerFigures?.fee_earner_id).toBe('FE005');
          expect(feMine.myWeeklyTime?.feeEarnerId).toBe('FE005');
        }

        const feFirm = await getFirmFinance('P-000002');
        expect(isActionDenied(feFirm)).toBe(true);
        if (isActionDenied(feFirm)) {
          expect(feFirm.code).toBe('FORBIDDEN');
          expect(feFirm.message).toContain('finance:view');
        }

        // R314: Unlinked PMS matters fail closed on all 4 matter-level loaders, while getFirmFinance includes them, and allUnlinkedPmsMatters requires finance:manage_links
        const pms = await getTenantPmsSource(testDataResetContext());
        const pmsLinks = await getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(
          testDataResetContext(),
        );
        const linkedMatterCodes = new Set(
          pmsLinks.filter((l) => l.entityType === 'matter').map((l) => l.pmsCode),
        );
        const unlinkedMatterCodes = pms
          .listMatters()
          .map((m) => m.matter_code)
          .filter((c) => !linkedMatterCodes.has(c));
        expect(unlinkedMatterCodes.length).toBe(9);
        expect(unlinkedMatterCodes).toContain('BRI001-0002');
        expect(unlinkedMatterCodes).toContain('SEV001-0002');

        if (!isActionDenied(feRows)) {
          for (const unlinkedCode of unlinkedMatterCodes) {
            expect(feRows.allMatterFins.some((m) => m.matter_code === unlinkedCode)).toBe(
              false,
            );
            expect(feRows.pmsAgedDebt.some((i) => i.matter_code === unlinkedCode)).toBe(
              false,
            );
            expect(feRows.pmsInvoices.some((i) => i.matter_code === unlinkedCode)).toBe(
              false,
            );
            expect(
              feRows.pmsAllDisbursements.some((d) => d.matter_code === unlinkedCode),
            ).toBe(false);
            expect(unlinkedCode in feRows.pmsClientAccountByMatterCode).toBe(false);
          }
        }

        // Unlink PEN001-0001 (M-000001, where FE005 has 7.0h Oct time and £3,010 unbilled WIP across Sept+Oct) and verify getMyFinanceFigures excludes it
        const penLink = pmsLinks.find(
          (l) => l.entityType === 'matter' && l.pmsCode === 'PEN001-0001',
        );
        expect(penLink).toBeDefined();
        await getPmsRepository().deletePmsLinkById(testDataResetContext(), penLink!.id);
        const feMineWithoutPen = await getMyFinanceFigures('P-000002');
        await getPmsRepository().putPmsLink(testDataResetContext(), penLink!);
        expect(isActionDenied(feMineWithoutPen)).toBe(false);
        if (!isActionDenied(feMine) && !isActionDenied(feMineWithoutPen)) {
          expect(
            Math.round(
              ((feMine.myFeeEarnerFigures?.chargeable_hours_this_month ?? 0) -
                (feMineWithoutPen.myFeeEarnerFigures?.chargeable_hours_this_month ?? 0)) *
                10,
            ) / 10,
          ).toBe(7.0);
          expect(
            Math.round(
              ((feMine.myFeeEarnerFigures?.unbilled_wip ?? 0) -
                (feMineWithoutPen.myFeeEarnerFigures?.unbilled_wip ?? 0)) *
                100,
            ) / 100,
          ).toBe(3010);
        }

        // getClientPmsViewBundle for O-000005 (SEV001) excludes unlinked SEV001-0002 for a finance:view_matter user
        const feClientBundle = await getClientPmsViewBundle(
          'organisation',
          'O-000005',
          'P-000002',
        );
        expect(isActionDenied(feClientBundle)).toBe(false);
        if (!isActionDenied(feClientBundle)) {
          expect(
            feClientBundle.clientBundle?.matters.map((m) => m.matter_code),
          ).toEqual(['SEV001-0001']);
          expect(
            feClientBundle.clientBundle?.invoices.some(
              (inv) => inv.matter_code === 'SEV001-0002',
            ),
          ).toBe(false);
        }

        // getMatterPmsViewBundle on unlinked M-000002: allUnlinkedPmsMatters is empty without finance:manage_links and populated with finance:manage_links
        const feMatterBundle = await getMatterPmsViewBundle('M-000002', 'P-000002');
        expect(isActionDenied(feMatterBundle)).toBe(false);
        if (!isActionDenied(feMatterBundle)) {
          expect(feMatterBundle.matterBundle).toBeNull();
          expect(feMatterBundle.allUnlinkedPmsMatters).toEqual([]);
          expect(feMatterBundle.unlinkedPmsMattersForClient).toEqual([]);
        }
        const partnerMatterBundle = await getMatterPmsViewBundle('M-000002', 'P-000001');
        expect(isActionDenied(partnerMatterBundle)).toBe(false);
        if (!isActionDenied(partnerMatterBundle)) {
          expect(partnerMatterBundle.allUnlinkedPmsMatters).toEqual([]);
          expect(partnerMatterBundle.unlinkedPmsMattersForClient).toEqual([]);
        }
        const adminMatterBundle = await getMatterPmsViewBundle('M-000002', 'P-000004');
        expect(isActionDenied(adminMatterBundle)).toBe(false);
        if (!isActionDenied(adminMatterBundle)) {
          expect(adminMatterBundle.allUnlinkedPmsMatters.length).toBe(9);
        }

        // getFirmFinance (finance:view) includes unlinked PMS rows in firm totals (£181,673.48)
        if (!isActionDenied(okFirm)) {
          expect(okFirm.pmsMonthlyFeesBilled.yearToDateTotal).toBe(181673.48);
        }
      } finally {
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('4. restricted matters (1 staff matter and 1 ethical-wall matter in PMS) are excluded from every firm, client, and fee-earner rollup total with exact row-sum deltas', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
        const round1 = (n: number) => Math.round((n + Number.EPSILON) * 10) / 10;
        const ctx = testTenantCtx('P-000001');
        const matterRepo = getMatterRepository();
        const partyRepo = getPartyRepository();
        const allMatters = await matterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctx);
        const pms = await getTenantPmsSource(testDataResetContext());
        const extractInfo = pms.getExtractInfo();

        // BAY001-0001 (M-000014, Bay Cafés Ltd): mark as staff matter restricted to P-000001
        // (has billed=2750, wip=0, paid=0, debt=3300, overdueDebt=3300 in 90+ bucket)
        const staffMatter = allMatters.find((m) => m.matterNumber === 'BAY001-0001')!;
        staffMatter.isStaffMatter = true;
        staffMatter.restrictedAccessUserIds = ['P-000001'];
        staffMatter.leadFeeEarnerId = 'P-000001';
        staffMatter.responsiblePartnerId = 'P-000001';
        staffMatter.supervisingPartnerId = 'P-000001';
        staffMatter.teamMemberIds = [];
        await matterRepo.putMatter(ctx, staffMatter, { expectedRowVersion: null });

        // BRI001-0003 (M-000010, Acquisition of Afon Care Homes Ltd, Brightwater Care Group Ltd):
        // mark as ethical-wall matter restricted to P-000001 and P-000004 (has billed=41842, wip=11057, paid=29793, debt=22637.40 in Not yet due, octHours=41.5 including 24.1h / £8,194 WIP by FE002 P-000004)
        const wallMatter = allMatters.find(
          (m) => m.matterNumber === 'BRI001-0003' && m.title.includes('Afon Care'),
        )!;
        wallMatter.hasEthicalWall = true;
        wallMatter.restrictedAccessUserIds = ['P-000001', 'P-000004'];
        wallMatter.leadFeeEarnerId = 'P-000001';
        wallMatter.responsiblePartnerId = 'P-000001';
        wallMatter.supervisingPartnerId = 'P-000001';
        wallMatter.teamMemberIds = [];
        await matterRepo.putMatter(ctx, wallMatter, { expectedRowVersion: null });

        // Allow-listed user: P-000001 (Partner, holds finance:view & finance:view_matter, and is on both allow-lists)
        // Outsider user: P-000009 (Gethin Powell, Finance Manager, holds finance:view & finance:view_matter, on neither allow-list)
        const allowFirm = await getFirmFinance('P-000001');
        const outsiderFirm = await getFirmFinance('P-000009');
        expect(isActionDenied(allowFirm)).toBe(false);
        expect(isActionDenied(outsiderFirm)).toBe(false);
        if (isActionDenied(allowFirm) || isActionDenied(outsiderFirm)) return;

        // 0. Assert allowFirm equals buildFirmFinanceRollups(rows, new Set())
        const baselineRollups = buildFirmFinanceRollups(
          {
            asAtDate: extractInfo.asAtDate,
            feeEarners: pms.listFeeEarners(),
            clients: pms.listClients(),
            matterFinancials: pms.getAllMatterFinancials(),
            invoices: pms.listAllInvoiceBalances(),
            timeEntries: pms.listAllTimeEntries(),
            payments: pms.listAllPayments(),
          },
          new Set(),
        );
        expect(allowFirm.pmsMonthlyFeesBilled).toEqual(
          baselineRollups.pmsMonthlyFeesBilled,
        );
        expect(allowFirm.pmsCashReceived).toEqual(baselineRollups.pmsCashReceived);
        expect(allowFirm.pmsDepartmentFinancials).toEqual(
          baselineRollups.pmsDepartmentFinancials,
        );
        expect(allowFirm.allFeeEarnerPerformance).toEqual(
          baselineRollups.allFeeEarnerPerformance,
        );
        expect(allowFirm.allClientFins).toEqual(baselineRollups.allClientFins);

        // Summed rows of the staff matter (BAY001-0001) and walled matter (BRI001-0003):
        // Fees billed: 2750 + 41842 = 44592
        // Unbilled WIP: 0 + 11057 = 11057
        // Outstanding debt: 3300 + 22637.40 = 25937.40
        // Overdue debt: 3300 + 0 = 3300
        // Current-month (Oct) chargeable hours: 0 + 41.5 = 41.5
        // Previous-month (Sep) cash receipts: 0 + 29793 = 29793 (1 receipt)

        // 1. Monthly fees billed: allowed - outsider === 44592
        expect(
          round2(
            allowFirm.pmsMonthlyFeesBilled.yearToDateTotal -
              outsiderFirm.pmsMonthlyFeesBilled.yearToDateTotal,
          ),
        ).toBe(44592);

        // 2. Cash received: allowed - outsider equals exact payments on restricted matters
        expect(
          round2(
            allowFirm.pmsCashReceived.previousMonthTotal -
              outsiderFirm.pmsCashReceived.previousMonthTotal,
          ),
        ).toBe(29793);
        expect(
          allowFirm.pmsCashReceived.previousMonthReceiptCount -
            outsiderFirm.pmsCashReceived.previousMonthReceiptCount,
        ).toBe(1);

        // 3. Fee-earner performance: chargeable hours, current-month hours, time value, and WIP deltas
        const allowTotalMonthHours = round1(
          allowFirm.allFeeEarnerPerformance.reduce(
            (s, f) => s + f.chargeable_hours_this_month,
            0,
          ),
        );
        const outsiderTotalMonthHours = round1(
          outsiderFirm.allFeeEarnerPerformance.reduce(
            (s, f) => s + f.chargeable_hours_this_month,
            0,
          ),
        );
        expect(round1(allowTotalMonthHours - outsiderTotalMonthHours)).toBe(41.5);

        const allowTotalWip = round2(
          allowFirm.allFeeEarnerPerformance.reduce((s, f) => s + f.unbilled_wip, 0),
        );
        const outsiderTotalWip = round2(
          outsiderFirm.allFeeEarnerPerformance.reduce((s, f) => s + f.unbilled_wip, 0),
        );
        expect(round2(allowTotalWip - outsiderTotalWip)).toBe(11057);

        // 4. Department financials & firmTotal: exact deltas for billed, WIP, debt, overdueDebt, and currentMonthHours
        expect(
          round2(
            allowFirm.pmsDepartmentFinancials.firmTotal.billedThisYear -
              outsiderFirm.pmsDepartmentFinancials.firmTotal.billedThisYear,
          ),
        ).toBe(44592);
        expect(
          round2(
            allowFirm.pmsDepartmentFinancials.firmTotal.unbilledWip -
              outsiderFirm.pmsDepartmentFinancials.firmTotal.unbilledWip,
          ),
        ).toBe(11057);
        expect(
          round2(
            allowFirm.pmsDepartmentFinancials.firmTotal.outstandingDebt -
              outsiderFirm.pmsDepartmentFinancials.firmTotal.outstandingDebt,
          ),
        ).toBe(25937.4);
        expect(
          round2(
            allowFirm.pmsDepartmentFinancials.firmTotal.overdueDebt -
              outsiderFirm.pmsDepartmentFinancials.firmTotal.overdueDebt,
          ),
        ).toBe(3300);
        expect(
          round1(
            allowFirm.pmsDepartmentFinancials.firmTotal.currentMonthHours -
              outsiderFirm.pmsDepartmentFinancials.firmTotal.currentMonthHours,
          ),
        ).toBe(41.5);

        const allowPropDept = allowFirm.pmsDepartmentFinancials.departments.find(
          (d) => d.practiceArea === 'Real Estate & Property',
        )!;
        const outsiderPropDept = outsiderFirm.pmsDepartmentFinancials.departments.find(
          (d) => d.practiceArea === 'Real Estate & Property',
        )!;
        expect(round2(allowPropDept.overdueDebt - outsiderPropDept.overdueDebt)).toBe(
          3300,
        );

        const allowCorpDept = allowFirm.pmsDepartmentFinancials.departments.find(
          (d) => d.practiceArea === 'Corporate & Commercial',
        )!;
        const outsiderCorpDept = outsiderFirm.pmsDepartmentFinancials.departments.find(
          (d) => d.practiceArea === 'Corporate & Commercial',
        )!;
        expect(
          round1(allowCorpDept.currentMonthHours - outsiderCorpDept.currentMonthHours),
        ).toBe(41.5);

        // 5. Client financials (allClientFins): exact aged buckets and per-client cash (total_paid)
        const allowBay = allowFirm.allClientFins.find((c) => c.client_code === 'BAY001')!;
        const outsiderBay = outsiderFirm.allClientFins.find(
          (c) => c.client_code === 'BAY001',
        )!;
        expect(round2(allowBay.fees_billed - outsiderBay.fees_billed)).toBe(2750);
        expect(round2(allowBay.unbilled_wip - outsiderBay.unbilled_wip)).toBe(0);
        expect(round2(allowBay.total_paid - outsiderBay.total_paid)).toBe(0);
        expect(round2(allowBay.outstanding_debt - outsiderBay.outstanding_debt)).toBe(
          3300,
        );
        expect(round2(allowBay.aged_not_yet_due - outsiderBay.aged_not_yet_due)).toBe(0);
        expect(round2(allowBay.aged_1_30 - outsiderBay.aged_1_30)).toBe(0);
        expect(round2(allowBay.aged_31_60 - outsiderBay.aged_31_60)).toBe(0);
        expect(round2(allowBay.aged_61_90 - outsiderBay.aged_61_90)).toBe(0);
        expect(round2(allowBay.aged_90_plus - outsiderBay.aged_90_plus)).toBe(3300);

        const allowBri = allowFirm.allClientFins.find((c) => c.client_code === 'BRI001')!;
        const outsiderBri = outsiderFirm.allClientFins.find(
          (c) => c.client_code === 'BRI001',
        )!;
        expect(round2(allowBri.fees_billed - outsiderBri.fees_billed)).toBe(41842);
        expect(round2(allowBri.unbilled_wip - outsiderBri.unbilled_wip)).toBe(11057);
        expect(round2(allowBri.total_paid - outsiderBri.total_paid)).toBe(29793);
        expect(round2(allowBri.outstanding_debt - outsiderBri.outstanding_debt)).toBe(
          22637.4,
        );
        expect(round2(allowBri.aged_not_yet_due - outsiderBri.aged_not_yet_due)).toBe(
          22637.4,
        );
        expect(round2(allowBri.aged_1_30 - outsiderBri.aged_1_30)).toBe(0);

        // 6. Organisation profile client bundles (Bay Cafés Ltd and Brightwater Care Group Ltd)
        const allowBayOrgView = await getClientPmsViewBundle(
          'organisation',
          staffMatter.clientId,
          'P-000001',
        );
        const outsiderBayOrgView = await getClientPmsViewBundle(
          'organisation',
          staffMatter.clientId,
          'P-000009',
        );
        expect(isActionDenied(allowBayOrgView)).toBe(false);
        expect(isActionDenied(outsiderBayOrgView)).toBe(false);
        if (isActionDenied(allowBayOrgView) || isActionDenied(outsiderBayOrgView)) return;
        expect(
          round2(
            allowBayOrgView.clientBundle!.summary.fees_billed -
              outsiderBayOrgView.clientBundle!.summary.fees_billed,
          ),
        ).toBe(2750);
        expect(
          round2(
            allowBayOrgView.clientBundle!.summary.aged_90_plus -
              outsiderBayOrgView.clientBundle!.summary.aged_90_plus,
          ),
        ).toBe(3300);

        const allowBriOrgView = await getClientPmsViewBundle(
          'organisation',
          wallMatter.clientId,
          'P-000001',
        );
        const outsiderBriOrgView = await getClientPmsViewBundle(
          'organisation',
          wallMatter.clientId,
          'P-000009',
        );
        expect(isActionDenied(allowBriOrgView)).toBe(false);
        expect(isActionDenied(outsiderBriOrgView)).toBe(false);
        if (isActionDenied(allowBriOrgView) || isActionDenied(outsiderBriOrgView)) return;
        expect(
          round2(
            allowBriOrgView.clientBundle!.summary.total_paid -
              outsiderBriOrgView.clientBundle!.summary.total_paid,
          ),
        ).toBe(29793);
        expect(
          round2(
            allowBriOrgView.clientBundle!.summary.aged_not_yet_due -
              outsiderBriOrgView.clientBundle!.summary.aged_not_yet_due,
          ),
        ).toBe(22637.4);

        // 7. getMyFinanceFigures and buildFeeEarnerWeeklyTime exclusion for FE002 (P-000038, Gethin Lloyd)
        const fe002Person = (await partyRepo.getPersonById<import('@/domain/types').Person>(ctx, 'P-000038'))!;
        fe002Person.roles = ['partner', 'fee_earner'];
        await partyRepo.putPerson(ctx, fe002Person);
        wallMatter.restrictedAccessUserIds = ['P-000001', 'P-000038'];
        await matterRepo.putMatter(ctx, wallMatter, { expectedRowVersion: null });
        const allowMy = await getMyFinanceFigures('P-000038');
        wallMatter.leadFeeEarnerId = 'P-000001';
        wallMatter.restrictedAccessUserIds = ['P-000001'];
        await matterRepo.putMatter(ctx, wallMatter, { expectedRowVersion: null });
        const outsiderMy = await getMyFinanceFigures('P-000038');
        expect(isActionDenied(allowMy)).toBe(false);
        expect(isActionDenied(outsiderMy)).toBe(false);
        if (!isActionDenied(allowMy) && !isActionDenied(outsiderMy)) {
          expect(
            round1(
              (allowMy.myFeeEarnerFigures?.chargeable_hours_this_month ?? 0) -
                (outsiderMy.myFeeEarnerFigures?.chargeable_hours_this_month ?? 0),
            ),
          ).toBe(24.1);
          expect(
            round2(
              (allowMy.myFeeEarnerFigures?.unbilled_wip ?? 0) -
                (outsiderMy.myFeeEarnerFigures?.unbilled_wip ?? 0),
            ),
          ).toBe(8194);
          expect(
            round1(
              (allowMy.myWeeklyTime?.weekTotalHours ?? 0) -
                (outsiderMy.myWeeklyTime?.weekTotalHours ?? 0),
            ),
          ).toBe(9.8);
          expect(
            round1(
              (allowMy.myWeeklyTime?.monthToDateHours ?? 0) -
                (outsiderMy.myWeeklyTime?.monthToDateHours ?? 0),
            ),
          ).toBe(24.1);
          expect(
            round2(
              (allowMy.myWeeklyTime?.myUnbilledWip ?? 0) -
                (outsiderMy.myWeeklyTime?.myUnbilledWip ?? 0),
            ),
          ).toBe(8194);
        }

        // Direct buildFeeEarnerWeeklyTime check for FE002 with and without BRI001-0003 excluded
        const fe2 = pms.listFeeEarners().find((fe) => fe.fee_earner_id === 'FE002')!;
        const allTe = pms.listAllTimeEntries();
        const weekAllowed = buildFeeEarnerWeeklyTime({
          feeEarner: fe2,
          timeEntries: allTe,
          asAtDate: extractInfo.asAtDate,
        })!;
        const weekOutsider = buildFeeEarnerWeeklyTime({
          feeEarner: fe2,
          timeEntries: allTe.filter((t) => t.matter_code !== 'BRI001-0003'),
          asAtDate: extractInfo.asAtDate,
        })!;
        expect(round1(weekAllowed.weekTotalHours - weekOutsider.weekTotalHours)).toBe(9.8);
        expect(
          round1(weekAllowed.monthToDateHours - weekOutsider.monthToDateHours),
        ).toBe(24.1);
        expect(round2(weekAllowed.myUnbilledWip - weekOutsider.myUnbilledWip)).toBe(8194);

        // 8. getMatterFinanceRows(actor, [restrictedMatter.id]) for an outsider returns FORBIDDEN
        const deniedRestrictedRows = await getMatterFinanceRows('P-000009', [staffMatter.id]);
        expect(isActionDenied(deniedRestrictedRows)).toBe(true);
        if (isActionDenied(deniedRestrictedRows)) {
          expect(deniedRestrictedRows.code).toBe('FORBIDDEN');
          expect(deniedRestrictedRows.message).toBe('Matter not found or access denied.');
        }
        const deniedWallRows = await getMatterFinanceRows('P-000009', [wallMatter.id]);
        expect(isActionDenied(deniedWallRows)).toBe(true);
        if (isActionDenied(deniedWallRows)) {
          expect(deniedWallRows.code).toBe('FORBIDDEN');
          expect(deniedWallRows.message).toBe('Matter not found or access denied.');
        }
      } finally {
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('5. the three credit-control actions are denied without finance:credit_control, denied on an inaccessible matter, and allowed otherwise', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        const store = loadCommittedSeedStore();
        const ctx = testDataResetContext();
        const partner = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000001'))!;

        setTestEntraSessionOverride({
          personId: 'P-000001',
          tenantId: 'not-a-law-firm',
          oid: '00000000-0000-4000-8000-000000000001',
          tid: '00000000-0000-4000-8000-000000000099',
          sub: '00000000-0000-4000-8000-000000000001',
          email: 'rhian.morgan@notalawfirm.example',
          displayName: 'Rhian Morgan',
          entraRoles: [],
          mappedRoles: ['partner'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });

        // 1. Positive control: partner with finance:credit_control and access to HAR001-0003 (M-000013) succeeds
        const okBill = await requestMatterBillAction('HAR001-0003');
        expect(isActionDenied(okBill)).toBe(false);
        if (!isActionDenied(okBill)) {
          expect(okBill.ok).toBe(true);
        }

        const okWriteOff = await flagMatterWriteOffAction('HAR001-0003', 450);
        expect(isActionDenied(okWriteOff)).toBe(false);
        if (!isActionDenied(okWriteOff)) {
          expect(okWriteOff.ok).toBe(true);
        }

        const okCc = await recordInvoiceCreditControlActionAction({
          invoiceNumber: 'PV/2026/0040',
          matterCode: 'HAR001-0003',
          clientCode: 'HAR001',
          actionType: 'log_call',
          note: 'Spoke to AP team',
        });
        expect(isActionDenied(okCc)).toBe(false);
        if (!isActionDenied(okCc)) {
          expect(okCc.ok).toBe(true);
        }

        // 2. R315: Mismatched clientCode or invoiceNumber from another matter returns FORBIDDEN and writes no note or task
        const notesBeforeR315 = (await getPartyRepository().listAllNotes(ctx)).length;
        const tasksBeforeR315 = (await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx)).length;
        const mismatchedClientCc = await recordInvoiceCreditControlActionAction({
          invoiceNumber: 'PV/2026/0040',
          matterCode: 'HAR001-0003',
          clientCode: 'SEV001',
          actionType: 'log_call',
          note: 'Attempted cross-client chase note',
        });
        expect(isActionDenied(mismatchedClientCc)).toBe(true);
        if (isActionDenied(mismatchedClientCc)) {
          expect(mismatchedClientCc.code).toBe('FORBIDDEN');
          expect(mismatchedClientCc.message).toMatch(/Client code does not match/i);
        }
        expect((await getPartyRepository().listAllNotes(ctx)).length).toBe(notesBeforeR315);
        expect((await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx)).length).toBe(tasksBeforeR315);

        const wrongMatterInvoiceCc = await recordInvoiceCreditControlActionAction({
          invoiceNumber: 'PV/2026/0021', // belongs to BAY001-0001, not HAR001-0003
          matterCode: 'HAR001-0003',
          clientCode: 'HAR001',
          actionType: 'log_call',
          note: 'Attempted cross-matter invoice chase',
        });
        expect(isActionDenied(wrongMatterInvoiceCc)).toBe(true);
        if (isActionDenied(wrongMatterInvoiceCc)) {
          expect(wrongMatterInvoiceCc.code).toBe('FORBIDDEN');
          expect(wrongMatterInvoiceCc.message).toMatch(
            /Invoice does not belong to the specified matter/i,
          );
        }
        expect((await getPartyRepository().listAllNotes(ctx)).length).toBe(notesBeforeR315);
        expect((await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx)).length).toBe(tasksBeforeR315);

        // 2b. R337: An unlinked PMS code whose text equals the matterNumber of an accessible 1Squared matter returns FORBIDDEN on all 3 actions and writes no task, sign-off, or note, and invalid amountGbp values are rejected
        const allPmsLinksR337 = await getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(ctx);
        const removedHarLink = allPmsLinksR337.find(
          (l) => l.entityType === 'matter' && l.pmsCode === 'HAR001-0003',
        );
        expect(removedHarLink).toBeDefined();
        await getPmsRepository().deletePmsLinkById(ctx, removedHarLink!.id);
        const signOffsBeforeR337 = (await getTaskWorkflowRepository().listAllSignOffsUnfiltered(ctx)).length;
        try {
          const unlinkedBill = await requestMatterBillAction('HAR001-0003');
          expect(isActionDenied(unlinkedBill)).toBe(true);
          if (isActionDenied(unlinkedBill)) {
            expect(unlinkedBill.code).toBe('FORBIDDEN');
            expect(unlinkedBill.message).toBe('Matter not found or access denied.');
          }

          const unlinkedWriteOff = await flagMatterWriteOffAction('HAR001-0003', 450);
          expect(isActionDenied(unlinkedWriteOff)).toBe(true);
          if (isActionDenied(unlinkedWriteOff)) {
            expect(unlinkedWriteOff.code).toBe('FORBIDDEN');
            expect(unlinkedWriteOff.message).toBe('Matter not found or access denied.');
          }

          const unlinkedCc = await recordInvoiceCreditControlActionAction({
            invoiceNumber: 'PV/2026/0040',
            matterCode: 'HAR001-0003',
            clientCode: 'HAR001',
            actionType: 'log_call',
            note: 'Should fail on unlinked matter',
          });
          expect(isActionDenied(unlinkedCc)).toBe(true);
          if (isActionDenied(unlinkedCc)) {
            expect(unlinkedCc.code).toBe('FORBIDDEN');
            expect(unlinkedCc.message).toBe('Matter not found or access denied.');
          }

          expect((await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx)).length).toBe(tasksBeforeR315);
          expect((await getTaskWorkflowRepository().listAllSignOffsUnfiltered(ctx)).length).toBe(signOffsBeforeR337);
          expect((await getPartyRepository().listAllNotes(ctx)).length).toBe(notesBeforeR315);
        } finally {
          await getPmsRepository().putPmsLink(ctx, removedHarLink!);
        }

        for (const invalidAmount of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
          const badAmtRes = await flagMatterWriteOffAction('HAR001-0003', invalidAmount);
          expect(isActionDenied(badAmtRes)).toBe(true);
          if (isActionDenied(badAmtRes)) {
            expect(badAmtRes.code).toBe('FORBIDDEN');
            expect(badAmtRes.message).toMatch(/finite number greater than 0/i);
          }
        }
        expect((await getTaskWorkflowRepository().listAllSignOffsUnfiltered(ctx)).length).toBe(signOffsBeforeR337);

        // 2c. R372: A linked matter code whose PMS matter is missing from the PMS database returns FORBIDDEN on all 3 actions and writes no task, sign-off, or note
        const existingM1Links = (await getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(ctx)).filter(
          (l) => l.entityType === 'matter' && l.onesquaredId === 'M-000001',
        );
        for (const l of existingM1Links) {
          await getPmsRepository().deletePmsLinkById(ctx, l.id);
        }
        await getPmsRepository().putPmsLink(ctx, {
          id: 'PMSL-R372-MISSING-PMS',
          entityType: 'matter',
          onesquaredId: 'M-000001',
          pmsCode: 'MISSING999-0001',
          matchedBy: 'manual',
          matchedAt: '2026-10-16T09:00:00Z',
          matchedByUserId: 'P-000004',
        });
        try {
          const missingPmsBill = await requestMatterBillAction('MISSING999-0001');
          expect(isActionDenied(missingPmsBill)).toBe(true);
          if (isActionDenied(missingPmsBill)) {
            expect(missingPmsBill.code).toBe('FORBIDDEN');
            expect(missingPmsBill.message).toBe('Matter not found or access denied.');
          }

          const missingPmsWriteOff = await flagMatterWriteOffAction('MISSING999-0001', 450);
          expect(isActionDenied(missingPmsWriteOff)).toBe(true);
          if (isActionDenied(missingPmsWriteOff)) {
            expect(missingPmsWriteOff.code).toBe('FORBIDDEN');
            expect(missingPmsWriteOff.message).toBe('Matter not found or access denied.');
          }

          const missingPmsCc = await recordInvoiceCreditControlActionAction({
            invoiceNumber: 'PV/2026/0040',
            matterCode: 'MISSING999-0001',
            clientCode: 'PEN001',
            actionType: 'log_call',
            note: 'Should fail when PMS matter does not exist',
          });
          expect(isActionDenied(missingPmsCc)).toBe(true);
          if (isActionDenied(missingPmsCc)) {
            expect(missingPmsCc.code).toBe('FORBIDDEN');
            expect(missingPmsCc.message).toBe('Matter not found or access denied.');
          }

          expect((await getTaskWorkflowRepository().listAllTasksUnfiltered(ctx)).length).toBe(tasksBeforeR315);
          expect((await getTaskWorkflowRepository().listAllSignOffsUnfiltered(ctx)).length).toBe(signOffsBeforeR337);
          expect((await getPartyRepository().listAllNotes(ctx)).length).toBe(notesBeforeR315);
        } finally {
          await getPmsRepository().deletePmsLinkById(ctx, 'PMSL-R372-MISSING-PMS');
          for (const l of existingM1Links) {
            await getPmsRepository().putPmsLink(ctx, l);
          }
        }

        // 3. Revoke finance:credit_control on partner: all 3 actions return FORBIDDEN mentioning finance:credit_control
        partner.permissionOverrides = {
          grant: [],
          revoke: ['finance:credit_control'],
        };
        await getPartyRepository().putPerson(ctx, partner);

        const noPermBill = await requestMatterBillAction('HAR001-0003');
        expect(isActionDenied(noPermBill)).toBe(true);
        if (isActionDenied(noPermBill)) {
          expect(noPermBill.code).toBe('FORBIDDEN');
          expect(noPermBill.message).toContain('finance:credit_control');
        }

        const noPermWriteOff = await flagMatterWriteOffAction('HAR001-0003', 450);
        expect(isActionDenied(noPermWriteOff)).toBe(true);
        if (isActionDenied(noPermWriteOff)) {
          expect(noPermWriteOff.code).toBe('FORBIDDEN');
          expect(noPermWriteOff.message).toContain('finance:credit_control');
        }

        const noPermCc = await recordInvoiceCreditControlActionAction({
          invoiceNumber: 'PV/2026/0040',
          matterCode: 'HAR001-0003',
          clientCode: 'HAR001',
          actionType: 'log_call',
        });
        expect(isActionDenied(noPermCc)).toBe(true);
        if (isActionDenied(noPermCc)) {
          expect(noPermCc.code).toBe('FORBIDDEN');
          expect(noPermCc.message).toContain('finance:credit_control');
        }

        // 3. Restore finance:credit_control, but restrict HAR001-0003 (M-000013) to P-000004 only: all 3 actions return FORBIDDEN
        partner.permissionOverrides = undefined;
        await getPartyRepository().putPerson(ctx, partner);
        const allMatters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
        const targetMatter = allMatters.find((m) => m.matterNumber === 'HAR001-0003')!;
        targetMatter.isStaffMatter = true;
        targetMatter.restrictedAccessUserIds = ['P-000004'];
        targetMatter.leadFeeEarnerId = 'P-000004';
        targetMatter.responsiblePartnerId = 'P-000004';
        targetMatter.supervisingPartnerId = 'P-000004';
        targetMatter.teamMemberIds = [];
        await getMatterRepository().putMatter(ctx, targetMatter, { expectedRowVersion: null });

        const restrictedBill = await requestMatterBillAction('HAR001-0003');
        expect(isActionDenied(restrictedBill)).toBe(true);
        if (isActionDenied(restrictedBill)) {
          expect(restrictedBill.code).toBe('FORBIDDEN');
          expect(restrictedBill.message).toMatch(/access denied/i);
        }

        const restrictedWriteOff = await flagMatterWriteOffAction('HAR001-0003', 450);
        expect(isActionDenied(restrictedWriteOff)).toBe(true);
        if (isActionDenied(restrictedWriteOff)) {
          expect(restrictedWriteOff.code).toBe('FORBIDDEN');
          expect(restrictedWriteOff.message).toMatch(/access denied/i);
        }

        const restrictedCc = await recordInvoiceCreditControlActionAction({
          invoiceNumber: 'PV/2026/0040',
          matterCode: 'HAR001-0003',
          clientCode: 'HAR001',
          actionType: 'escalate',
        });
        expect(isActionDenied(restrictedCc)).toBe(true);
        if (isActionDenied(restrictedCc)) {
          expect(restrictedCc.code).toBe('FORBIDDEN');
          expect(restrictedCc.message).toMatch(/access denied/i);
        }
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });
  });

  describe('Stage 0 Exit Round 1 — Finance Permissions & Live Admin MFA (R525, R526, R527)', () => {
    it('R525: getPmsAdminSnapshot and createRecordFromPms require finance:manage_links, and syncMatterCostsRatesFromPms requires admin:access + MFA', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const ctx = testDataResetContext();
        const partyRepo = getPartyRepository();
        const partner = (await partyRepo.getPersonById<Person>(ctx, 'P-000001'))!;
        const prevOverrides = partner.permissionOverrides;

        // Give P-000001 admin:access and contact:create, but NOT finance:manage_links
        partner.permissionOverrides = {
          grant: ['admin:access', 'contact:create'],
          revoke: ['finance:manage_links'],
          reason: 'R525 test: admin:access without finance:manage_links',
        };
        await partyRepo.putPerson(ctx, partner);

        const adminWithoutLinksDenied = await runAsTestActor('P-000001', () =>
          getPmsAdminSnapshot('P-000001'),
        );
        expect(isActionDenied(adminWithoutLinksDenied)).toBe(true);
        if (isActionDenied(adminWithoutLinksDenied)) {
          expect(adminWithoutLinksDenied.code).toBe('FORBIDDEN');
          expect(adminWithoutLinksDenied.message).toContain('finance:manage_links');
        }

        const createWithoutLinksDenied = await runAsTestActor('P-000001', () =>
          createRecordFromPms('organisation', 'CL001', 'P-000001', {
            mfaVerified: true,
          }),
        );
        expect(isActionDenied(createWithoutLinksDenied)).toBe(true);
        if (isActionDenied(createWithoutLinksDenied)) {
          expect(createWithoutLinksDenied.code).toBe('FORBIDDEN');
          expect(createWithoutLinksDenied.message).toContain('finance:manage_links');
        }

        // Actor without admin:access cannot call syncMatterCostsRatesFromPms
        await expect(
          runAsTestActor('P-000002', () =>
            syncMatterCostsRatesFromPms('P-000002'),
          ),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });

        // Positive control: P-000004 (admin with MFA + finance:manage_links) succeeds on getPmsAdminSnapshot
        partner.permissionOverrides = prevOverrides;
        await partyRepo.putPerson(ctx, partner);

        const adminAllowed = await runAsTestActor('P-000004', () =>
          getPmsAdminSnapshot('P-000004'),
        );
        expect(isActionDenied(adminAllowed)).toBe(false);
      } finally {
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });

    it('R526 (D2): scopes getMatterFinanceRows to own/team matters without finance:view, preserves partner full access, and leaves getMatterPmsViewBundle unchanged', async () => {
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const ctx = testDataResetContext();
        const [matters, links] = await Promise.all([
          getMatterRepository().listAllMattersUnfiltered<Matter>(ctx),
          getPmsRepository().listPmsLinks<import('@/domain/types').PmsLink>(ctx),
        ]);
        const linkByMatterId = new Map(
          links
            .filter((l) => l.entityType === 'matter')
            .map((l) => [l.onesquaredId, l.pmsCode]),
        );

        const ownLinkedCodes = new Set<string>();
        const otherUnrestrictedLinkedMatters: Matter[] = [];
        for (const m of matters) {
          if (m.mergedIntoId) continue;
          const pmsCode = linkByMatterId.get(m.id);
          if (!pmsCode) continue;
          if (m.isStaffMatter || m.hasEthicalWall || (m.restrictedAccessUserIds?.length ?? 0) > 0) {
            continue;
          }
          if (resolveMatterDefaultResponsiblePersonIds(m).includes('P-000002')) {
            ownLinkedCodes.add(pmsCode);
          } else {
            otherUnrestrictedLinkedMatters.push(m);
          }
        }
        expect(ownLinkedCodes.size).toBeGreaterThan(0);
        expect(otherUnrestrictedLinkedMatters.length).toBeGreaterThan(0);
        const nonTeamMatter = otherUnrestrictedLinkedMatters[0]!;
        const nonTeamPmsCode = linkByMatterId.get(nonTeamMatter.id)!;

        // Fee earner P-000002 (finance:view_matter only) sees ONLY own/team linked matters
        const feRows = await runAsTestActor('P-000002', () =>
          getMatterFinanceRows('P-000002'),
        );
        expect(isActionDenied(feRows)).toBe(false);
        if (!isActionDenied(feRows)) {
          const returnedCodes = new Set(feRows.allMatterFins.map((f) => f.matter_code));
          expect(returnedCodes.size).toBe(ownLinkedCodes.size);
          for (const code of returnedCodes) {
            expect(ownLinkedCodes.has(code)).toBe(true);
          }
          expect(returnedCodes.has(nonTeamPmsCode)).toBe(false);
          expect(feRows.allMatterFins.some((f) => f.matter_code === nonTeamPmsCode)).toBe(false);
          expect(feRows.pmsInvoices.some((i) => i.matter_code === nonTeamPmsCode)).toBe(false);
          expect(feRows.pmsAgedDebt.some((d) => d.matter_code === nonTeamPmsCode)).toBe(false);
        }

        // Explicit matterIds targeting a non-team matter is also denied without finance:view
        const feExplicitOtherDenied = await runAsTestActor('P-000002', () =>
          getMatterFinanceRows('P-000002', [nonTeamMatter.id]),
        );
        expect(isActionDenied(feExplicitOtherDenied)).toBe(true);
        if (isActionDenied(feExplicitOtherDenied)) {
          expect(feExplicitOtherDenied.code).toBe('FORBIDDEN');
        }

        // D2: Per-matter PMS view on the matter page remains unchanged (finance:view_matter + matter access)
        const feMatterPageBundle = await runAsTestActor('P-000002', () =>
          getMatterPmsViewBundle(nonTeamMatter.id, 'P-000002'),
        );
        expect(isActionDenied(feMatterPageBundle)).toBe(false);

        // Partner P-000001 (holds finance:view) still sees all accessible linked matters, including non-team ones
        const partnerRows = await runAsTestActor('P-000001', () =>
          getMatterFinanceRows('P-000001'),
        );
        expect(isActionDenied(partnerRows)).toBe(false);
        if (!isActionDenied(partnerRows)) {
          expect(
            partnerRows.allMatterFins.some((f) => f.matter_code === nonTeamPmsCode),
          ).toBe(true);
        }
      } finally {
        setTestEntraSessionOverride(undefined);
      }
    });

    it('R527 (D3): refuses disabling requireMfaForAdminPermissions in live overrides/preview and enforces admin MFA in live resolver & template approval defence-in-depth', async () => {
      const baseRaw = structuredClone(
        getActiveTenantRawBaseConfig() as Record<string, unknown>,
      );
      const liveRawConfig: Record<string, unknown> = {
        ...baseRaw,
        environment: 'live',
        integrations: {
          ...(baseRaw.integrations as Record<string, unknown>),
          pmsConnectionSecretVaultRef: 'kv://kv-notalawfirm-live/pms-connection-string',
          companiesHouseApiKeyVaultRef: 'kv://kv-notalawfirm-live/companies-house-api-key',
        },
        featureFlags: {
          ...((baseRaw.featureFlags as Record<string, unknown>) ?? {}),
          enableDemoMode: false,
        },
      };

      const prevPlatformEnv = process.env.PLATFORM_ENVIRONMENT;
      const prevAuthSecret = process.env.AUTH_SECRET;
      try {
        await resetAllDemoData('P-000001', testDataResetContext());
        const partyRepo = getPartyRepository();
        const testSeedCtx = testTenantCtx('P-000001');
        const [liveAdminPerson, liveTargetPerson] = await Promise.all([
          partyRepo.getPersonById<Person>(testSeedCtx, 'P-000004'),
          partyRepo.getPersonById<Person>(testSeedCtx, 'P-000002'),
        ]);
        expect(liveAdminPerson).not.toBeNull();
        expect(liveTargetPerson).not.toBeNull();

        process.env.PLATFORM_ENVIRONMENT = 'live';
        process.env.AUTH_SECRET = 'test-auth-secret-32-bytes-minimum-length';
        setActiveTenantConfigForTesting(liveRawConfig, { environment: 'live' });
        const liveSeedCtx = resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: 'P-000004',
            tenantId: 'not-a-law-firm',
            name: 'Admin',
            email: 'huw.pritchard@notalawfirm.example',
            roles: ['admin'],
            mfaVerified: true,
          },
          hostingMode: 'multi_tenant',
          environment: 'live',
          correlationId: 'corr-r527-live-seed',
        });
        await partyRepo.putPerson(liveSeedCtx, liveAdminPerson!);
        await partyRepo.putPerson(liveSeedCtx, liveTargetPerson!);
        const activeRbac = getDefaultTenantRbacConfig();

        // 1. Runtime RBAC config save refuses requireMfaForAdminPermissions: false in live
        const updateDenied = await runAsTestActor('P-000004', () =>
          updateTenantRbacConfig(
            {
              identityMapping: {
                ...activeRbac.identityMapping,
                requireMfaForAdminPermissions: false,
              },
            },
            'P-000004',
            { mfaVerified: true },
          ),
        );
        expect(updateDenied.ok).toBe(false);
        expect(updateDenied.code).toBe('FORBIDDEN');

        // 2. Runtime preview also refuses requireMfaForAdminPermissions: false in live
        const previewDenied = await runAsTestActor('P-000004', () =>
          previewRbacOverrides(
            'P-000002',
            {
              grant: [],
              revoke: [],
              rbacConfig: {
                ...activeRbac,
                identityMapping: {
                  ...activeRbac.identityMapping,
                  requireMfaForAdminPermissions: false,
                },
              },
            },
            'P-000004',
            { mfaVerified: true },
          ),
        );
        expect(previewDenied.ok).toBe(false);
        expect(previewDenied.code).toBe('FORBIDDEN');

        // 3. Defence-in-depth: resolver ignores false in live
        clearPermissionRequestCache();
        const forcedRbacFalse: RbacConfiguration = {
          ...activeRbac,
          identityMapping: {
            ...activeRbac.identityMapping,
            requireMfaForAdminPermissions: false,
          },
        };
        const liveResolvedNoMfa = resolvePermissions({
          context: {
            tenantId: 'not-a-law-firm',
            correlationId: 'corr-r527-live',
            actorId: 'P-000004',
            actorRoles: ['admin'],
            mfaVerified: false,
          },
          config: {
            environment: 'live',
            rbac: forcedRbacFalse,
          },
          actor: {
            userId: 'P-000004',
            roles: ['admin'],
          },
        });
        expect(liveResolvedNoMfa.requireMfaForAdminPermissions).toBe(true);
        expect(liveResolvedNoMfa.mfaPendingPermissions.has('admin:access')).toBe(true);

        // Non-live (test/dev) still honours requireMfaForAdminPermissions: false
        const testResolvedNoMfa = resolvePermissions({
          context: {
            tenantId: 'not-a-law-firm',
            correlationId: 'corr-r527-test',
            actorId: 'P-000004',
            actorRoles: ['admin'],
            mfaVerified: false,
          },
          config: {
            environment: 'test',
            rbac: forcedRbacFalse,
          },
          actor: {
            userId: 'P-000004',
            roles: ['admin'],
          },
        });
        expect(testResolvedNoMfa.requireMfaForAdminPermissions).toBe(false);
        expect(testResolvedNoMfa.mfaPendingPermissions.has('admin:access')).toBe(false);

        // 4. Defence-in-depth in template approval workflow even if live config had false in memory
        const liveCfgForcedFalse = {
          ...getActiveTenantConfiguration(),
          environment: 'live' as const,
          rbac: forcedRbacFalse,
        };
        const docRepo = new TenantDocumentRepository();
        const docCtx = resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: 'P-000001',
            tenantId: 'not-a-law-firm',
            name: 'Rhian Morgan',
            email: 'rhian.morgan@notalawfirm.example',
            roles: ['managing_partner'],
            mfaVerified: false,
          },
          hostingMode: 'multi_tenant',
          environment: 'live',
          correlationId: 'corr-r527-doc-approve',
        });
        await docRepo.putTemplate(docCtx, {
          id: 'TPL-R527',
          tenantId: 'not-a-law-firm',
          code: 'R527_TEST',
          name: 'R527 Test',
          description: 'Test',
          category: 'General',
          tags: [],
          outputDocumentType: 'letter',
          filenamePattern: '{{matter.reference}}',
          availabilityRules: { sourceContexts: ['matter'] },
          activeVersionId: null,
          status: 'Submitted',
          createdByUserId: 'P-000002',
          createdAt: '2026-11-19T00:00:00Z',
          updatedAt: '2026-11-19T00:00:00Z',
        });
        await docRepo.putTemplateVersion(docCtx, {
          id: 'VER-R527',
          tenantId: 'not-a-law-firm',
          templateId: 'TPL-R527',
          versionNumber: 1,
          engine: 'basic-merge',
          status: 'Submitted',
          storageProvider: 'local-fs',
          blobKey: 'templates/ver-r527.docx',
          fileName: 'ver-r527.docx',
          fileSha256: 'abc',
          fileSizeBytes: 100,
          scanStatus: 'clean',
          extractedPlaceholders: [],
          fieldMappings: {},
          promptedFields: [],
          createdByUserId: 'P-000002',
          createdAt: '2026-11-19T00:00:00Z',
          submittedByUserId: 'P-000002',
          submittedAt: '2026-11-19T01:00:00Z',
        });
        await expect(
          approveTemplateVersion({
            ctx: docCtx,
            repo: docRepo,
            actor: {
              id: 'P-000001',
              tenantId: docCtx.tenantId,
              roles: ['managing_partner'],
              mfaVerified: false,
            },
            config: liveCfgForcedFalse,
            versionId: 'VER-R527',
          }),
        ).rejects.toThrow(/MFA_REQUIRED/);
      } finally {
        if (prevPlatformEnv === undefined) {
          delete process.env.PLATFORM_ENVIRONMENT;
        } else {
          process.env.PLATFORM_ENVIRONMENT = prevPlatformEnv;
        }
        if (prevAuthSecret === undefined) {
          delete process.env.AUTH_SECRET;
        } else {
          process.env.AUTH_SECRET = prevAuthSecret;
        }
        setActiveTenantConfigForTesting(null);
        setTestEntraSessionOverride(undefined);
        clearPermissionRequestCache();
      }
    });

    it('R547 & R559: resolver defaults omitted environment to live MFA enforcement and threads environment across null-user, unmatched Entra, and left-rail callers', () => {
      clearPermissionRequestCache();
      const activeRbac = getDefaultTenantRbacConfig();
      const forcedRbacFalse: RbacConfiguration = {
        ...activeRbac,
        identityMapping: {
          ...activeRbac.identityMapping,
          requireMfaForAdminPermissions: false,
        },
      };

      // 1. Direct resolvePermissions with omitted environment defaults to live (MFA required)
      const omittedEnvResolved = resolvePermissions({
        context: {
          tenantId: 'not-a-law-firm',
          correlationId: 'corr-r547-omitted',
          actorId: 'P-000004',
          actorRoles: ['admin'],
          mfaVerified: false,
        },
        config: { rbac: forcedRbacFalse },
        actor: { userId: 'P-000004', roles: ['admin'] },
      });
      expect(omittedEnvResolved.requireMfaForAdminPermissions).toBe(true);
      expect(omittedEnvResolved.mfaPendingPermissions.has('admin:access')).toBe(
        true,
      );

      // 2. Null-user branch in resolvePersonPermissionSet always fails closed
      //    (empty set, requireMfaForAdminPermissions: true even when environment is 'test')
      const nullUserOmitted = domainResolvePersonPermissionSet(null, {
        tenantId: 'not-a-law-firm',
        config: { rbac: forcedRbacFalse },
      });
      expect(nullUserOmitted.requireMfaForAdminPermissions).toBe(true);
      expect(nullUserOmitted.permissions.size).toBe(0);
      const nullUserExplicitTest = domainResolvePersonPermissionSet(null, {
        tenantId: 'not-a-law-firm',
        config: { environment: 'test', rbac: forcedRbacFalse },
      });
      expect(nullUserExplicitTest.requireMfaForAdminPermissions).toBe(true);
      expect(nullUserExplicitTest.permissions.size).toBe(0);

      //    For a real admin user, omitted environment defaults to live MFA enforcement (true)
      //    while explicit 'test' honours requireMfaForAdminPermissions: false
      const adminPerson = makeTestPerson({ id: 'P-000004', roles: ['admin'] });
      const adminOmittedEnv = domainResolvePersonPermissionSet(adminPerson, {
        tenantId: 'not-a-law-firm',
        config: { rbac: forcedRbacFalse },
      });
      expect(adminOmittedEnv.requireMfaForAdminPermissions).toBe(true);
      const adminTestEnv = domainResolvePersonPermissionSet(adminPerson, {
        tenantId: 'not-a-law-firm',
        config: { environment: 'test', rbac: forcedRbacFalse },
      });
      expect(adminTestEnv.requireMfaForAdminPermissions).toBe(false);

      // 3. Unmatched Entra user in resolvePersonForEntraClaims defaults omitted environment to live and honours threaded environment
      const unmatchedClaims = {
        sub: 'entra-unmatched-r547',
        oid: '00000000-0000-4000-8000-999999990547',
        preferred_username: 'unmatched.admin@notalawfirm.example',
        roles: ['admin'],
        amr: ['pwd'],
      };
      const unmatchedOmitted = domainResolvePersonForEntraClaims({
        claims: unmatchedClaims,
        people: [],
        tenantId: 'not-a-law-firm',
        rbacConfig: forcedRbacFalse,
      });
      expect(unmatchedOmitted.person).toBeNull();
      expect(unmatchedOmitted.permissions.requireMfaForAdminPermissions).toBe(
        true,
      );
      expect(
        unmatchedOmitted.permissions.mfaPendingPermissions.has('admin:access'),
      ).toBe(true);

      const unmatchedTestEnv = domainResolvePersonForEntraClaims({
        claims: unmatchedClaims,
        people: [],
        tenantId: 'not-a-law-firm',
        rbacConfig: forcedRbacFalse,
        environment: 'test',
      });
      expect(unmatchedTestEnv.permissions.requireMfaForAdminPermissions).toBe(
        false,
      );
      expect(
        unmatchedTestEnv.permissions.mfaPendingPermissions.has('admin:access'),
      ).toBe(false);

      // 4. Left-rail visibility threads optional environment without throwing or failing live mode
      const liveRail = domainGetLeftRailVisibility('admin', ['admin'], {
        tenantId: 'not-a-law-firm',
        config: { environment: 'live', rbac: forcedRbacFalse },
      });
      expect(liveRail.admin).toBe(true);
    });

    it('R570: documents decisive restrictedAccessUserIds precedence in canAccessMatter docstring, ADR 0014 and rbac-reference, and verifies seed restricted-matter allow-lists', () => {
      const repoRoot = path.resolve(__dirname, '../..');
      const resolverSrc = fs.readFileSync(
        path.join(repoRoot, 'core/src/domain/rbac/resolver.ts'),
        'utf8',
      );
      const adr0014 = fs.readFileSync(
        path.join(
          repoRoot,
          'docs/decisions/0014-staff-matter-access-by-permission.md',
        ),
        'utf8',
      );
      const rbacRef = fs.readFileSync(
        path.join(repoRoot, 'docs/rbac-reference.md'),
        'utf8',
      );

      expect(resolverSrc).not.toMatch(/plus named matter participants/i);
      expect(resolverSrc).toMatch(
        /decisive when non-empty[\s\S]*restrictedAccessUserIds|non-empty `restrictedAccessUserIds`[\s\S]*decisive/i,
      );

      expect(adr0014).not.toMatch(/plus the matter's named participants/i);
      expect(adr0014).not.toMatch(/plus named matter participants/i);
      expect(adr0014).toMatch(/restrictedAccessUserIds[\s\S]*decisive/i);

      expect(rbacRef).not.toMatch(/plus named matter participants/i);
      expect(rbacRef).toMatch(/decisive/i);
      expect(rbacRef).toMatch(/hasEthicalWall/);

      // Audit both committed seed JSON and dynamically built seed store:
      // every restricted matter allow-list must cover partner, supervisor, fee earner, and team.
      for (const seedStore of [loadCommittedSeedStore(), createSeedStore()]) {
        const restrictedMatters = seedStore.matters.filter(
          (m) =>
            Boolean(m.isStaffMatter) ||
            Boolean(m.hasEthicalWall) ||
            (Array.isArray(m.restrictedAccessUserIds) &&
              m.restrictedAccessUserIds.length > 0),
        );
        for (const m of restrictedMatters) {
          const allowSet = new Set(m.restrictedAccessUserIds ?? []);
          const owningTeam = m.owningTeamId
            ? seedStore.teams.find((t) => t.id === m.owningTeamId)
            : undefined;
          const expectedIds = [
            m.responsiblePartnerId,
            m.supervisingPartnerId,
            m.leadFeeEarnerId,
            m.relationshipPartnerId,
            ...(m.teamMemberIds ?? []),
            ...(owningTeam?.memberIds ?? []),
          ].filter((id): id is string => Boolean(id));
          for (const pid of expectedIds) {
            expect(allowSet.has(pid)).toBe(true);
          }
        }
      }
    });
  });

  describe('R532: MFA enforcement on listFirmAuditEntriesPage and anonymiseExpiredEnquiriesAction', () => {
    it('requires verified MFA for listFirmAuditEntriesPage and anonymiseExpiredEnquiriesAction while allowing verified MFA calls', async () => {
      await resetAllDemoData('P-000001', testDataResetContext());
      try {
        // 1. listFirmAuditEntriesPage denies admin with mfaVerified: false -> MFA_REQUIRED
        const auditDeniedNoMfa = await runAsTestActor(
          'P-000004',
          () => listFirmAuditEntriesPage('P-000004'),
          { roles: ['admin'], mfaVerified: false },
        );
        expect(isActionDenied(auditDeniedNoMfa)).toBe(true);
        if (isActionDenied(auditDeniedNoMfa)) {
          expect(auditDeniedNoMfa.code).toBe('MFA_REQUIRED');
        }
        expect(auditDeniedNoMfa.entries).toEqual([]);

        const auditAllowedMfa = await runAsTestActor(
          'P-000004',
          () => listFirmAuditEntriesPage('P-000004', { limit: 5 }),
          { roles: ['admin'], mfaVerified: true },
        );
        expect(isActionDenied(auditAllowedMfa)).toBe(false);

        // 2. anonymiseExpiredEnquiriesAction denies risk_compliance with mfaVerified: false -> MFA_REQUIRED
        setTestActorSession('P-000003', { roles: ['risk_compliance'], mfaVerified: false });
        const anonDeniedNoMfa = await runAsTestActor(
          'P-000003',
          () => anonymiseExpiredEnquiriesAction(),
          { roles: ['risk_compliance'], mfaVerified: false },
        );
        expect(isActionDenied(anonDeniedNoMfa)).toBe(true);
        if (isActionDenied(anonDeniedNoMfa)) {
          expect(anonDeniedNoMfa.code).toBe('MFA_REQUIRED');
        }

        setTestActorSession('P-000003', { roles: ['risk_compliance'], mfaVerified: true });
        const anonAllowedMfa = await runAsTestActor(
          'P-000003',
          () => anonymiseExpiredEnquiriesAction(),
          { roles: ['risk_compliance'], mfaVerified: true },
        );
        expect(isActionDenied(anonAllowedMfa)).toBe(false);
      } finally {
        setTestActorSession(null);
        setTestEntraSessionOverride(undefined);
        await resetAllDemoData('P-000001', testDataResetContext());
      }
    });
  });
});
