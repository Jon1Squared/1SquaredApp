/**
 * S1-09b Automated Verification Suite (`core/tests/information-barriers-s109b.test.ts`).
 *
 * Covers Stage 1 WP4 S1-09b requirements (client `person` & `organisation` barriers,
 * Decision 5 client-to-matter cascades via `client_id` and `additional_client_ids_json`,
 * Decision 6 employee-person refusal, direct generated `document` barriers,
 * R897 cascade impact preview + pre-filled team allow-list, R900 redacted conflict &
 * duplicate checks, atomic party-merge barrier repointing & refusal oracle fix,
 * S1-09a Suggestions 4-5 masked targets & server-side target search, Rule 9 two-tenant
 * isolation, and R890 extended SQL-vs-TS parity proof).
 *
 * Invented fixtures only (`not-a-law-firm`, `tenant-alpha`, `tenant-bravo`, `P-0000NN`).
 */

import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
  SharePointDocumentStoreProvider,
  TenantDocumentRepository,
  TenantInformationBarrierRepository,
  TenantMatterRepository,
  TenantIntakeQuoteRepository,
  TenantOutboxRepository,
  canAccessMatter,
  canActorAccessGeneratedDocument,
  createViewerBarrierContextInternal,
  drainEmailOutboxForTenant,
  toBarrierTargetKey,
  type EmailSender,
  evaluateTargetBarrierAccess,
  loadAndValidateTenantConfig,
  resolveTenantFromVerifiedToken,
  type GeneratedDocumentRecord,
  type RbacConfiguration,
  type TenantConfiguration,
  type TenantContext,
  type ViewerBarrierContext,
} from '../src/index';
import { isActionDenied } from '@/domain/actionResult';
import {
  hasUnapprovedRestrictedMatches,
  reconcileServerConflictMatches,
  searchMatterConflicts,
} from '@/domain/matterConflicts';
import type { MicrosoftGraphCalendarAdapter } from '@/domain/keyDateCalendarSync';
import type { KeyDate } from '@/domain/keyDates.types';
import type {
  ConflictCheckParty,
  ConflictCheckRecordInput,
  Enquiry,
  Matter,
  Organisation,
  Person,
  Quote,
  Task,
} from '@/domain/types';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getChasingRepository,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getKeyDateRepository,
  getMatterRepository,
  getMoneyOnAccountRepository,
  getPartyRepository,
  getPmsRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import {
  ensureMatterDocumentStoreProvisioned,
  flushDocumentLifecycleSyncForTesting,
  resetDocumentStoreSingletonsForTesting,
} from '@/server/documentStoreServices';
import {
  downloadGeneratedDocumentService,
  getDocumentGenerationSnapshotForUser,
  getInitializedDocGenContext,
} from '@/server/documentGenerationServices';
import {
  createSignedEntraSessionCookie,
  setTestEntraSessionOverride,
  verifySignedEntraSessionCookie,
} from '@/server/entraAuth';
import { GET as getDocumentDownloadRoute } from '@/app/api/documents/download/route';
import {
  BARRIER_MASKED_TARGET_LABEL,
  RESTRICTED_DUPLICATE_WARNING_MESSAGE,
  createInformationBarrierRecord,
  liftInformationBarrierRecord,
  listAuditEntriesForRecord,
  updateInformationBarrierRecord,
  type BarrierTargetSearchItem,
  type InformationBarrierView,
} from '@/server/informationBarrierServices';
import { notifyUnassignedLeaverBarrierReviews } from '@/server/notificationDeliveryServices';
import { sanitizeTasksForSystemWriteInPlace } from '@/server/barrierTaskAssignmentServices';
import {
  loadBarriersPageData,
  loadOrganisationDetailPageData,
  loadPersonDetailPageData,
} from '@/server/pageLoaders';
import { canPersonAccessBarrierTarget, resolvePersonPermissionSet } from '@/server/rbacRuntime';
import { loadEffectiveTenantRbacConfig } from '@/server/serviceSupport';
import {
  resetAllDemoData,
  addTaskCommentRecord,
  assignEnquiryRecord,
  closeEnquiryRecord,
  createOrProposeKeyDateRecord,
  createRegisterRecordService,
  executeCommunicationChasesForTenant,
  executeKeyDateRemindersForTenant,
  extractConflictSignalsFromParties,
  loadScopedConflictSearchGraphForParity,
  logQuoteFollowUpRecord,
  prepareEnquiryConversion,
  prepareQuoteConversionRecord,
  reassignLeaverOwnedRecords,
  recordInvoiceCreditControlAction,
  requestMatterBill,
  runMatterConflictSearchRecord,
  saveEnquiryRecord,
  saveTaskRecord,
  supersedeConfirmedKeyDateRecord,
  takeTaskRecord,
  transitionRegisterRecordService,
  saveMatterRecord,
  saveQuoteRecord,
  updateMatterConflictRecord,
} from '@/server/services';
import { instantiateWorkTypeAutoTasksInTx } from '@/server/workTypeServiceHelpers';
import { buildRecordVisibility } from '@/server/visibility';
import {
  runAsTestActor,
  setTestActorSession,
  testTenantCtx,
} from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import {
  createAndSendMoneyOnAccountRequestAction,
  createInformationBarrierAction,
  dismissDuplicateAction,
  getInformationBarrierDetailAction,
  liftInformationBarrierAction,
  listClientPriorMattersAction,
  listClientRateOverridesAction,
  listInformationBarriersAction,
  mergeRecordsAction,
  previewClientBarrierImpactAction,
  previewIntakeDuplicatesAndConflictsAction,
  runMatterConflictSearchAction,
  saveMoneyOnAccountConfigAction,
  saveOrganisationAction,
  savePersonAction,
  searchBarrierTargetsAction,
  updateInformationBarrierAction,
} from '@/app/actions';

function makeIsolatedCtx(
  tenantId: 'tenant-alpha' | 'tenant-bravo',
  actorId: string,
  roles: readonly string[] = ['partner', 'fee_earner', 'risk_compliance', 'barrier_manage'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Test Actor ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example.invalid`,
      tenantId,
      roles: [...roles],
      mfaVerified,
    },
    correlationId: `corr-s109b-${tenantId}-${actorId}`,
    environment: 'test',
    hostingMode: 'multi_tenant',
  });
}

async function runAsActionActor<T>(
  actorId: string,
  fn: () => Promise<T>,
  options?: { roles?: readonly string[]; mfaVerified?: boolean; tenantId?: string },
): Promise<T> {
  setTestActorSession(actorId, options);
  try {
    return await runAsTestActor(actorId, fn, options);
  } finally {
    setTestActorSession(null);
  }
}

function makeClientPerson(params: {
  id: string;
  firstName: string;
  surname: string;
  email: string;
}): Person {
  const seed = createSeedStore();
  const template = seed.people.find((p) => !p.isEmployee) ?? seed.people[0]!;
  return {
    ...structuredClone(template),
    id: params.id,
    firstName: params.firstName,
    surname: params.surname,
    preferredName: '',
    otherNames: [],
    isEmployee: false,
    mergedIntoId: null,
    possibleMatchIds: [],
    notDuplicateOf: [],
    duplicateStatusId: 'duplicate_status.unique',
    recordStatusId: 'record_status.active',
    employment: null,
    roles: [],
    entraObjectId: undefined,
    emails: [
      {
        id: `EM-${params.id}`,
        address: params.email,
        typeId: template.emails[0]?.typeId ?? 'email_type.work',
        isPrimary: true,
      },
    ],
    phones: [
      {
        ...(template.phones[0] ?? {
          id: `PH-${params.id}`,
          typeId: 'phone_type.work',
          number: '02079460800',
        }),
        id: `PH-${params.id}`,
        number: '02079460800',
      },
    ],
    relationshipOwnerId: null,
  };
}

function makeClientOrganisation(id: string, legalName: string): Organisation {
  const template = createSeedStore().organisations[0]!;
  return {
    ...structuredClone(template),
    id,
    legalName,
    companyNumber: `CRN-${id}`,
    mergedIntoId: null,
    possibleMatchIds: [],
    notDuplicateOf: [],
    duplicateStatusId: 'duplicate_status.unique',
    recordStatusId: 'record_status.active',
    parentOrganisationId: null,
    registeredAddress: {
      ...(template.registeredAddress ?? { id: `ADR-${id}`, typeId: 'address_type.registered' }),
      line1: '14 Chancery Way',
      line2: '',
      town: 'London',
      county: 'Greater London',
      postcode: 'WC2A 1AA',
      countryId: null,
    },
    relationshipPartnerId: null,
  };
}

const BASE_LOW_RISK_ANSWERS: Record<string, string> = {
  ra_q1: 'ra_q1_existing',
  ra_q2: 'ra_q2_uk',
  ra_q3: 'ra_q3_direct',
  ra_q4: 'ra_q4_standard',
  ra_q5: 'ra_q5_simple',
  ra_q6: 'ra_q6_low',
};

function makeMinimalMatter(params: {
  id: string;
  matterNumber: string;
  title: string;
  clientId: string;
  additionalClientIds?: readonly string[];
  responsiblePartnerId?: string | null;
  supervisingPartnerId?: string | null;
  leadFeeEarnerId?: string | null;
  teamMemberIds?: readonly string[];
  relationshipPartnerId?: string | null;
  isStaffMatter?: boolean;
  hasEthicalWall?: boolean;
  restrictedAccessUserIds?: readonly string[];
}): Matter {
  const seedMatter = loadCommittedSeedStore().matters.find((m) => !m.isStaffMatter)!;
  const now = '2026-11-15T10:00:00.000Z';
  return {
    ...structuredClone(seedMatter),
    id: params.id,
    recordType: 'matter',
    recordOwnerId: params.leadFeeEarnerId ?? params.responsiblePartnerId ?? null,
    recordStatusId: 'record_status.active',
    createdById: 'P-000001',
    createdAt: now,
    updatedById: 'P-000001',
    updatedAt: now,
    sourceId: null,
    lastVerifiedAt: null,
    tags: [],
    duplicateStatusId: 'duplicate_status.unique',
    notDuplicateOf: [],
    possibleMatchIds: [],
    mergedIntoId: null,
    lastInteractionAt: null,
    customFields: {},
    matterNumber: params.matterNumber,
    title: params.title,
    shortDescription: `${params.title} description`,
    clientId: params.clientId,
    additionalClientIds: [...(params.additionalClientIds ?? [])],
    parentMatterId: null,
    relatedMatterIds: [],
    responsiblePartnerId: params.responsiblePartnerId ?? null,
    supervisingPartnerId: params.supervisingPartnerId ?? null,
    leadFeeEarnerId: params.leadFeeEarnerId ?? null,
    teamMemberIds: [...(params.teamMemberIds ?? [])],
    relationshipPartnerId: params.relationshipPartnerId ?? null,
    parties: [],
    conflictCheckStatus: 'Cleared',
    conflictCheckDate: '2026-11-15',
    conflictClearedById: 'P-000001',
    conflictNotes: '',
    fieldValues: { riskAssessment: { answers: BASE_LOW_RISK_ANSWERS } },
    isStaffMatter: params.isStaffMatter ?? false,
    hasEthicalWall: params.hasEthicalWall ?? false,
    restrictedAccessUserIds: [...(params.restrictedAccessUserIds ?? [])],
  };
}

function cloneSeedMatterTemplate(): Omit<
  Parameters<typeof saveMatterRecord>[0],
  'title'
> & { title: string } {
  const seed = createSeedStore();
  const baseMatter = structuredClone(seed.matters[0]!);
  return {
    ...baseMatter,
    id: undefined,
    matterNumber: undefined,
    isStaffMatter: false,
    hasEthicalWall: false,
    restrictedAccessUserIds: [],
    conflictCheckRecord: undefined,
    fieldValues: {
      ...(baseMatter.fieldValues ?? {}),
      riskAssessment: { answers: BASE_LOW_RISK_ANSWERS },
    },
  };
}

function makeSampleKeyDate(overrides: Partial<KeyDate> = {}): KeyDate {
  return {
    id: 'KD-S109B-1',
    matterId: 'M-000001',
    keyDateTypeId: 'limitation',
    category: 'limitation',
    title: 'Primary Statutory Limitation',
    dueDate: '2027-07-15',
    isCritical: true,
    status: 'confirmed',
    source: 'calculated',
    teamId: 'team.corporate',
    responsiblePersonIds: ['P-000001', 'P-000002'],
    verification: {
      required: true,
      proposedById: 'P-000001',
      proposedAt: '2026-11-10T10:00:00.000Z',
      verifiedById: 'P-000002',
      verifiedAt: '2026-11-10T10:05:00.000Z',
    },
    createdById: 'P-000001',
    createdAt: '2026-11-10T10:00:00.000Z',
    updatedById: 'P-000002',
    updatedAt: '2026-11-10T10:05:00.000Z',
    version: 2,
    ...overrides,
  };
}

afterEach(() => {
  setTestActorSession(null);
  vi.restoreAllMocks();
});

describe('S1-09b: Client (Person, Organisation) and Generated Document Information Barriers', () => {
  it('conflict_check_flags_barriered_client_as_restricted_match', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    let shieldedOrgId = '';
    let shieldedPersonId = '';
    const shieldedMatterTitle = 'Project Zephyr Restricted Acquisition Title';
    const shieldedOrgName = 'Zephyr Sovereign Aerospace Holdings Ltd';
    const shieldedPersonFirst = 'Beatrice';
    const shieldedPersonSurname = 'Thornicroft-Zephyr';

    await runAsActionActor(
      'P-000003',
      async () => {
        const orgRes = await saveOrganisationAction(
          { legalName: shieldedOrgName },
          {},
        );
        expect(isActionDenied(orgRes)).toBe(false);
        shieldedOrgId = (orgRes as { organisation: Organisation }).organisation.id;

        const personRes = await savePersonAction(
          {
            firstName: shieldedPersonFirst,
            surname: shieldedPersonSurname,
            emails: [
              {
                id: 'EM-ZEP-1',
                address: 'b.zephyr@zephyr-holdings.example',
                typeId: 'email_type.work',
                isPrimary: true,
              },
            ],
          },
          {},
        );
        expect(isActionDenied(personRes)).toBe(false);
        shieldedPersonId = (personRes as { person: Person }).person.id;

        const mRes = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: shieldedMatterTitle,
            clientId: shieldedOrgId,
            responsiblePartnerId: 'P-000003',
            leadFeeEarnerId: 'P-000003',
            teamMemberIds: ['P-000003'],
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(mRes.matter).toBeDefined();

        const bRes = await createInformationBarrierAction({
          name: 'Zephyr R900 Conflict Wall',
          reason: 'Restrict Zephyr client and principal',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'organisation', targetId: shieldedOrgId },
            { targetType: 'person', targetId: shieldedPersonId },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await runAsActionActor(
      'P-000002',
      async () => {
        const searchRes = await runMatterConflictSearchAction({
          parties: [
            {
              id: 'party-chk-1',
              name: 'Zephyr Sovereign',
              entityType: 'organisation',
              role: 'Client',
              linkedRecordId: null,
            },
            {
              id: 'party-chk-2',
              name: 'Beatrice Thornicroft-Zephyr',
              entityType: 'person',
              role: 'Other party',
              linkedRecordId: null,
            },
          ],
        });

        expect(searchRes.errors).toBeUndefined();
        expect(searchRes.matches.length).toBeGreaterThanOrEqual(1);
        const restrictedMatches = searchRes.matches.filter((m) => m.restricted === true);
        expect(restrictedMatches.length).toBeGreaterThanOrEqual(1);
        expect(searchRes.run?.potentialConflictsCount).toBeGreaterThanOrEqual(1);

        const matchesWithoutCallerPartyName = searchRes.matches.map((m) => ({
          matchedRecordId: m.matchedRecordId,
          matchedRecordName: m.matchedRecordName,
          matchedRecordType: m.matchedRecordType,
          whereFound: m.whereFound,
          matterId: m.matterId,
          matterNumber: m.matterNumber,
          responsiblePartnerId: m.responsiblePartnerId,
          responsiblePartnerName: m.responsiblePartnerName,
          restricted: m.restricted,
          note: m.note,
        }));
        const serialisedMatches = JSON.stringify(matchesWithoutCallerPartyName);
        expect(serialisedMatches).not.toContain(shieldedOrgId);
        expect(serialisedMatches).not.toContain(shieldedPersonId);
        expect(serialisedMatches).not.toContain(shieldedOrgName);
        expect(serialisedMatches).not.toContain('Zephyr Sovereign');
        expect(serialisedMatches).not.toContain(shieldedPersonSurname);
        expect(serialisedMatches).not.toContain(shieldedMatterTitle);

        const intakeRes = await previewIntakeDuplicatesAndConflictsAction({
          kind: 'enquiry',
          firstName: shieldedPersonFirst,
          lastName: shieldedPersonSurname,
          callingOnBehalfOf: 'Zephyr Sovereign',
          otherPartiesNamed: `${shieldedPersonFirst} ${shieldedPersonSurname}`,
          includeConflicts: true,
        });
        expect(isActionDenied(intakeRes)).toBe(false);
        if (!isActionDenied(intakeRes)) {
          expect(intakeRes.conflictSearch?.hasBlockingConflict).toBe(true);
          expect(
            intakeRes.conflictSearch?.allConflicts.some(
              (m) => m.blocking === true && m.recordId.startsWith('restricted-'),
            ),
          ).toBe(true);
          const serialisedIntake = JSON.stringify(intakeRes.conflictSearch);
          expect(serialisedIntake).not.toContain(shieldedOrgId);
          expect(serialisedIntake).not.toContain(shieldedPersonId);
          expect(serialisedIntake).not.toContain(shieldedOrgName);
          expect(serialisedIntake).not.toContain('Aerospace Holdings');
          expect(serialisedIntake).not.toContain(shieldedMatterTitle);
        }
      },
      { roles: ['fee_earner', 'partner'], mfaVerified: true },
    );
  });

  it('duplicate_check_flags_barriered_party_without_details', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    let visiblePersonId = '';
    let barrieredPersonId = '';
    let visibleOrgId = '';
    let barrieredOrgId = '';
    const barrieredPersonFirst = 'Alastair';
    const barrieredPersonSurname = 'Zephyrus-Barriered';
    const barrieredPersonEmail = 'alastair.pennifold@restricted-dup.example';
    const barrieredOrgName = 'Kestrel Obsidian Treasury Ltd';
    const barrieredOrgCrn = '09988776';

    await runAsActionActor(
      'P-000003',
      async () => {
        const vpRes = await savePersonAction(
          {
            firstName: 'Alastair',
            surname: 'Prentice',
            emails: [
              {
                id: 'EM-DUP-VIS1',
                address: barrieredPersonEmail,
                typeId: 'email_type.work',
                isPrimary: true,
              },
            ],
          },
          {},
        );
        visiblePersonId = (vpRes as { person: Person }).person.id;

        const bpRes = await savePersonAction(
          {
            firstName: barrieredPersonFirst,
            surname: barrieredPersonSurname,
            emails: [
              {
                id: 'EM-DUP-P1',
                address: barrieredPersonEmail,
                typeId: 'email_type.work',
                isPrimary: true,
              },
            ],
          },
          {},
        );
        barrieredPersonId = (bpRes as { person: Person }).person.id;

        const voRes = await saveOrganisationAction(
          { legalName: 'Kestrel Obsidian Clean Trading Ltd' },
          {},
        );
        visibleOrgId = (voRes as { organisation: Organisation }).organisation.id;

        const boRes = await saveOrganisationAction(
          { legalName: barrieredOrgName, companyNumber: barrieredOrgCrn },
          {},
        );
        barrieredOrgId = (boRes as { organisation: Organisation }).organisation.id;

        const partyRepo = getPartyRepository();
        const ctx3 = testTenantCtx('P-000003');
        const visP = (await partyRepo.getPersonById<Person>(ctx3, visiblePersonId, {
          includeRestricted: true,
        }))!;
        await partyRepo.putPerson(ctx3, {
          ...visP,
          possibleMatchIds: [barrieredPersonId],
        });
        const visO = (await partyRepo.getOrganisationById<Organisation>(ctx3, visibleOrgId, {
          includeRestricted: true,
        }))!;
        await partyRepo.putOrganisation(ctx3, {
          ...visO,
          possibleMatchIds: [barrieredOrgId],
        });

        const wallRes = await createInformationBarrierAction({
          name: 'R900 Duplicate Shield',
          reason: 'Hide duplicate person & organisation identity from outsiders',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'person', targetId: barrieredPersonId },
            { targetType: 'organisation', targetId: barrieredOrgId },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((wallRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await runAsActionActor(
      'P-000001',
      async () => {
        const intakePersonRes = await previewIntakeDuplicatesAndConflictsAction({
          kind: 'person',
          firstName: barrieredPersonFirst,
          lastName: barrieredPersonSurname,
          surname: barrieredPersonSurname,
          emails: [barrieredPersonEmail],
        });
        expect(isActionDenied(intakePersonRes)).toBe(false);
        if (!isActionDenied(intakePersonRes)) {
          expect(intakePersonRes.hasRestrictedDuplicateMatch).toBe(true);
          expect(intakePersonRes.restrictedDuplicateWarning).toBe(
            RESTRICTED_DUPLICATE_WARNING_MESSAGE,
          );
          expect(
            intakePersonRes.duplicatePeople.some((d) => d.record.id === barrieredPersonId),
          ).toBe(false);
          const json = JSON.stringify(intakePersonRes);
          expect(json).not.toContain(barrieredPersonId);
          expect(json).not.toContain(barrieredPersonSurname);
        }

        const intakeOrgRes = await previewIntakeDuplicatesAndConflictsAction({
          kind: 'organisation',
          legalName: barrieredOrgName,
          companyNumber: barrieredOrgCrn,
        });
        expect(isActionDenied(intakeOrgRes)).toBe(false);
        if (!isActionDenied(intakeOrgRes)) {
          expect(intakeOrgRes.hasRestrictedDuplicateMatch).toBe(true);
          expect(intakeOrgRes.restrictedDuplicateWarning).toBe(
            RESTRICTED_DUPLICATE_WARNING_MESSAGE,
          );
          expect(
            intakeOrgRes.duplicateOrganisations.some((d) => d.record.id === barrieredOrgId),
          ).toBe(false);
          const json = JSON.stringify(intakeOrgRes);
          expect(json).not.toContain(barrieredOrgId);
          expect(json).not.toContain(barrieredOrgName);
          expect(json).not.toContain(barrieredOrgCrn);
        }

        const personPage = await loadPersonDetailPageData('P-000001', visiblePersonId);
        expect(personPage).not.toBeNull();
        expect('person' in personPage!).toBe(true);
        if (personPage && 'person' in personPage) {
          expect(personPage.restrictedDuplicateWarning).toBe(
            RESTRICTED_DUPLICATE_WARNING_MESSAGE,
          );
          expect(personPage.person.possibleMatchIds).not.toContain(barrieredPersonId);
        }
        expect(JSON.stringify(personPage)).not.toContain(barrieredPersonId);
        expect(JSON.stringify(personPage)).not.toContain(barrieredPersonSurname);

        const orgPage = await loadOrganisationDetailPageData('P-000001', visibleOrgId);
        expect(orgPage).not.toBeNull();
        expect('organisation' in orgPage!).toBe(true);
        if (orgPage && 'organisation' in orgPage) {
          expect(orgPage.restrictedDuplicateWarning).toBe(
            RESTRICTED_DUPLICATE_WARNING_MESSAGE,
          );
          expect(orgPage.organisation.possibleMatchIds).not.toContain(barrieredOrgId);
        }
        expect(JSON.stringify(orgPage)).not.toContain(barrieredOrgId);
        expect(JSON.stringify(orgPage)).not.toContain(barrieredOrgName);

        const dismissBlockedPerson = await dismissDuplicateAction(
          'person',
          visiblePersonId,
          barrieredPersonId,
        );
        expect(isActionDenied(dismissBlockedPerson)).toBe(true);

        const dismissAllPerson = await dismissDuplicateAction('person', visiblePersonId, null);
        expect(isActionDenied(dismissAllPerson)).toBe(true);

        const mergeBlockedPerson = await mergeRecordsAction(
          'person',
          visiblePersonId,
          barrieredPersonId,
        );
        expect(isActionDenied(mergeBlockedPerson)).toBe(true);

        const mergeBlockedOrg = await mergeRecordsAction(
          'organisation',
          visibleOrgId,
          barrieredOrgId,
        );
        expect(isActionDenied(mergeBlockedOrg)).toBe(true);
      },
      { roles: ['partner', 'fee_earner', 'record_merge'], mfaVerified: true },
    );
  });

  it('employee_person_target_refused_active_and_former', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = getPartyRepository();
    const ctx3 = testTenantCtx('P-000003');

    const leaverPerson = (await partyRepo.getPersonById<Person>(ctx3, 'P-000039', {
      includeRestricted: true,
    }))!;
    expect(leaverPerson).not.toBeNull();
    await partyRepo.putPerson(ctx3, {
      ...leaverPerson,
      employment: leaverPerson.employment
        ? { ...leaverPerson.employment, status: 'Leaver' }
        : leaverPerson.employment,
    });

    const clientPersonId = 'P-S109B-EXT-CLIENT';
    await partyRepo.putPerson(
      ctx3,
      makeClientPerson({
        id: clientPersonId,
        firstName: 'Harriet',
        surname: 'External-Client',
        email: 'harriet.client@external.example',
      }),
    );

    await runAsActionActor(
      'P-000003',
      async () => {
        const activeEmpCreate = await createInformationBarrierAction({
          name: 'Active Emp Wall',
          reason: 'Must refuse active employee',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: 'P-000002' }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((activeEmpCreate as { ok: boolean }).ok).toBe(false);
        expect((activeEmpCreate as { code: string }).code).toBe(
          BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
        );

        const leaverCreate = await createInformationBarrierAction({
          name: 'Former Emp Wall',
          reason: 'Must refuse former employee / leaver',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: 'P-000039' }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((leaverCreate as { ok: boolean }).ok).toBe(false);
        expect((leaverCreate as { code: string }).code).toBe(
          BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
        );

        const validClientCreate = await createInformationBarrierAction({
          name: 'External Client Wall',
          reason: 'Valid client person target',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: clientPersonId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((validClientCreate as { ok: boolean }).ok).toBe(true);
        const created = (validClientCreate as { ok: true; barrier: InformationBarrierView })
          .barrier;

        const updateLeaver = await updateInformationBarrierAction({
          barrierId: created.id,
          expectedRowVersion: created.rowVersion,
          name: created.name,
          reason: created.reason,
          targets: [
            { targetType: 'person', targetId: clientPersonId },
            { targetType: 'person', targetId: 'P-000039' },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((updateLeaver as { ok: boolean }).ok).toBe(false);
        expect((updateLeaver as { code: string }).code).toBe(
          BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
        );
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await expect(
      barrierRepo.withTenantTransaction(ctx3, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctx3, {
          name: 'Repo Active Emp Refusal',
          reason: 'Repo FOR SHARE guard',
          sourceKind: 'manual',
          createdByPersonId: 'P-000003',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: 'P-000002' }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        }),
      ),
    ).rejects.toThrow(BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE);

    await expect(
      barrierRepo.withTenantTransaction(ctx3, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctx3, {
          name: 'Repo Former Emp Refusal',
          reason: 'Repo FOR SHARE leaver guard',
          sourceKind: 'manual',
          createdByPersonId: 'P-000003',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: 'P-000039' }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        }),
      ),
    ).rejects.toThrow(BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE);

    const existingWall = (
      await barrierRepo.listActiveBarriersForTargets(ctx3, {
        personIds: [clientPersonId],
      })
    )[0]!;
    await expect(
      barrierRepo.withTenantTransaction(ctx3, (tx) =>
        barrierRepo.updateBarrierInTx(tx, ctx3, {
          barrierId: existingWall.id,
          expectedRowVersion: existingWall.rowVersion,
          updatedByPersonId: 'P-000003',
          name: existingWall.name,
          reason: existingWall.reason,
          targets: [{ targetType: 'person', targetId: 'P-000039' }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        }),
      ),
    ).rejects.toThrow(BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE);

    // R923: Legacy former staff with isEmployee=false and ZERO HR rows (employment/sensitive purged)
    // must still be blocked whenever any staff marker remains (Entra OID, role assignment, work email, team).
    const hrRepo = getHrAndRbacRepository();
    const baseCleanClient = makeClientPerson({
      id: 'P-R923-BASE',
      firstName: 'Legacy',
      surname: 'Unticked',
      email: 'legacy@external.invalid',
    });
    const purgeHrRows = async (pid: string) => {
      await barrierRepo.withTenantTransaction(ctx3, async (tx) => {
        await tx.query('DELETE FROM public.employee_sensitive_records WHERE tenant_id = $1 AND person_id = $2', [ctx3.tenantId, pid]);
        await tx.query('DELETE FROM public.employee_employment_records WHERE tenant_id = $1 AND person_id = $2', [ctx3.tenantId, pid]);
      });
    };

    const legacyEntraId = 'P-R923-ENTRA';
    await partyRepo.putPerson(ctx3, {
      ...structuredClone(baseCleanClient),
      id: legacyEntraId,
      firstName: 'LegacyEntra',
      surname: 'Marker923',
      entraObjectId: '00000000-0000-4000-8000-000000000923',
    });
    await purgeHrRows(legacyEntraId);

    const legacyRoleId = 'P-R923-ROLE';
    await partyRepo.putPerson(ctx3, {
      ...structuredClone(baseCleanClient),
      id: legacyRoleId,
      firstName: 'LegacyRole',
      surname: 'Marker923',
      appRole: 'fee_earner',
      roles: ['fee_earner'],
    });
    await purgeHrRows(legacyRoleId);

    const legacyWorkEmailId = 'P-R923-EMAIL';
    await partyRepo.putPerson(ctx3, {
      ...structuredClone(baseCleanClient),
      id: legacyWorkEmailId,
      firstName: 'LegacyWorkEmail',
      surname: 'Marker923',
    });
    await purgeHrRows(legacyWorkEmailId);
    await barrierRepo.withTenantTransaction(ctx3, async (tx) => {
      await tx.query(
        `INSERT INTO public.person_emails (tenant_id, person_id, email_lower, source, is_primary, active)
         VALUES ($1, $2, $3, 'firm_work_email', TRUE, TRUE)
         ON CONFLICT DO NOTHING`,
        [ctx3.tenantId, legacyWorkEmailId, 'former.staff.923@notalawfirm.example'],
      );
    });

    const legacyTeamId = 'P-R923-TEAM';
    await partyRepo.putPerson(ctx3, {
      ...structuredClone(baseCleanClient),
      id: legacyTeamId,
      firstName: 'LegacyTeam',
      surname: 'Marker923',
    });
    await purgeHrRows(legacyTeamId);
    const seedTeam = (await hrRepo.listAllTeams(ctx3))[0]!;
    await hrRepo.putTeam(ctx3, {
      ...seedTeam,
      memberIds: Array.from(new Set([...(seedTeam.memberIds ?? []), legacyTeamId])),
    });

    await runAsActionActor(
      'P-000003',
      async () => {
        for (const markerPersonId of [
          legacyEntraId,
          legacyRoleId,
          legacyWorkEmailId,
          legacyTeamId,
        ]) {
          await expect(
            barrierRepo.withTenantTransaction(ctx3, (tx) =>
              barrierRepo.createBarrierInTx(tx, ctx3, {
                name: `Refuse Legacy Staff Marker ${markerPersonId}`,
                reason: 'R923 legacy former staff marker must be blocked',
                sourceKind: 'manual',
                createdByPersonId: 'P-000003',
                approvedByPersonId: 'P-000038',
                targets: [{ targetType: 'person', targetId: markerPersonId }],
                principals: [{ personId: 'P-000003', effect: 'allow' }],
              }),
            ),
          ).rejects.toThrow(BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE);

          const prevRes = await previewClientBarrierImpactAction({
            targetType: 'person',
            targetIds: [markerPersonId],
          });
          expect((prevRes as { ok: boolean; code?: string }).ok).toBe(false);
          expect((prevRes as { code?: string }).code).toBe(BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE);
        }

        const searchRes = await searchBarrierTargetsAction({
          targetType: 'person',
          query: 'Marker923',
        });
        expect((searchRes as { ok: boolean }).ok).toBe(true);
        const searchIds = (
          searchRes as { ok: true; items: readonly BarrierTargetSearchItem[] }
        ).items.map((i) => i.targetId);
        expect(searchIds).toEqual([]);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('client_barrier_cascades_via_client_id_and_additional_client_ids', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();

    const shieldedOrgId = 'ORG-S109B-CASCADE-1';
    const shieldedPersonId = 'P-S109B-CASCADE-1';
    const bystanderOrgId = 'ORG-S109B-BYSTANDER';
    await partyRepo.putOrganisation(
      ctx3,
      makeClientOrganisation(shieldedOrgId, 'Cascade Primary Client Plc'),
    );
    await partyRepo.putOrganisation(
      ctx3,
      makeClientOrganisation(bystanderOrgId, 'Bystander Clean Holdings Plc'),
    );
    await partyRepo.putPerson(
      ctx3,
      makeClientPerson({
        id: shieldedPersonId,
        firstName: 'joint',
        surname: 'Shielded-Person',
        email: 'joint.shielded@example.invalid',
      }),
    );

    const primaryMatterId = 'M-S109B-CASC-PRIM';
    const jointOrgMatterId = 'M-S109B-CASC-JOINO';
    const jointPersonMatterId = 'M-S109B-CASC-JOINP';

    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: primaryMatterId,
        matterNumber: 'NLF-S109B-CP',
        title: 'Primary Client Cascade Matter',
        clientId: shieldedOrgId,
        responsiblePartnerId: 'P-000002',
        leadFeeEarnerId: 'P-000002',
        teamMemberIds: ['P-000002', 'P-000003'],
      }),
      { expectedRowVersion: null },
    );
    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: jointOrgMatterId,
        matterNumber: 'NLF-S109B-JO',
        title: 'Additional Client Org Cascade Matter',
        clientId: bystanderOrgId,
        additionalClientIds: [shieldedOrgId],
        responsiblePartnerId: 'P-000002',
        leadFeeEarnerId: 'P-000002',
        teamMemberIds: ['P-000002', 'P-000003'],
      }),
      { expectedRowVersion: null },
    );
    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: jointPersonMatterId,
        matterNumber: 'NLF-S109B-JP',
        title: 'Additional Client Person Cascade Matter',
        clientId: bystanderOrgId,
        additionalClientIds: [shieldedPersonId],
        responsiblePartnerId: 'P-000002',
        leadFeeEarnerId: 'P-000002',
        teamMemberIds: ['P-000002', 'P-000003'],
      }),
      { expectedRowVersion: null },
    );

    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await createInformationBarrierAction({
          name: 'Decision 5 Client Cascade Barrier',
          reason: 'Protects client org and joint client person',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'organisation', targetId: shieldedOrgId },
            { targetType: 'person', targetId: shieldedPersonId },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((res as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // P-000002 is excluded even as responsiblePartner + leadFeeEarner across both columns
    expect(await matterRepo.getMatterById(ctx3, primaryMatterId, { viewerId: 'P-000002' })).toBeNull();
    expect(await matterRepo.getMatterById(ctx3, jointOrgMatterId, { viewerId: 'P-000002' })).toBeNull();
    expect(await matterRepo.getMatterById(ctx3, jointPersonMatterId, { viewerId: 'P-000002' })).toBeNull();

    // P-000003 (allow principal) sees all three, and hasEthicalWall remains false (derived from direct matter barriers only)
    for (const mId of [primaryMatterId, jointOrgMatterId, jointPersonMatterId]) {
      const m = await matterRepo.getMatterById<Matter>(ctx3, mId, { viewerId: 'P-000003' });
      expect(m).not.toBeNull();
      expect(m!.hasEthicalWall).toBe(false);
    }
  });

  it('party_merge_repoints_barrier_targets', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const barrierRepo = new TenantInformationBarrierRepository();
    const docRepo = new TenantDocumentRepository();
    let survivorPersonId = '';
    let mergedPersonId = '';
    let dedupBarrierId = '';
    let repointBarrierId = '';
    const mergedDocId = 'DOC-S109B-MERGE-P';

    await runAsActionActor(
      'P-000003',
      async () => {
        survivorPersonId = (
          (await savePersonAction(
            { firstName: 'Eleanor', surname: 'Vane-Survivor' },
            {},
          )) as { person: Person }
        ).person.id;
        mergedPersonId = (
          (await savePersonAction(
            { firstName: 'Eleanor', surname: 'Vane-Duplicate' },
            {},
          )) as { person: Person }
        ).person.id;

        dedupBarrierId = (
          (await createInformationBarrierAction({
            name: 'Shared Survivor + Merged Wall',
            reason: 'Verify PK dedup during repoint',
            approvedByPersonId: 'P-000038',
            targets: [
              { targetType: 'person', targetId: survivorPersonId },
              { targetType: 'person', targetId: mergedPersonId },
            ],
            principals: [{ personId: 'P-000003', effect: 'allow' }],
          })) as { barrier: { id: string } }
        ).barrier.id;

        repointBarrierId = (
          (await createInformationBarrierAction({
            name: 'Merged-Only Client Wall',
            reason: 'Verify target transfer to survivor',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'person', targetId: mergedPersonId }],
            principals: [{ personId: 'P-000003', effect: 'allow' }],
          })) as { barrier: { id: string } }
        ).barrier.id;

        await docRepo.putDocument(ctx3, {
          id: mergedDocId,
          tenantId: ctx3.tenantId,
          templateId: 'TPL-S109B',
          templateVersionId: 'TPLV-S109B',
          templateVersionNumber: 1,
          title: 'Client Engagement Letter for Merged Person',
          fileName: 'merged-letter.docx',
          documentType: 'letter',
          templateName: 'TPL-S109B',
          outputFormat: 'docx',
          mimeType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 128,
          fileSha256: 'abc123',
          storageProvider: 'local-fs',
          storageKey: 'docs/merged-letter.docx',
          primaryClientId: mergedPersonId,
          generatedByUserId: 'P-000003',
          generatedAt: '2026-11-15T10:00:00.000Z',
          isDeleted: false,
        });

        const mergeHist = await mergeRecordsAction(
          'person',
          survivorPersonId,
          mergedPersonId,
        );
        expect(isActionDenied(mergeHist)).toBe(false);
        expect(mergeHist.fieldsTaken).toContain('Generated documents');
      },
      { roles: ['risk_compliance', 'partner', 'record_merge'], mfaVerified: true },
    );

    // Survivor now carries both active barriers without duplicate PK rows; outsider P-000001 remains blocked
    const activeForSurvivor = await barrierRepo.listActiveBarriersForTargets(ctx3, {
      personIds: [survivorPersonId],
    });
    expect(activeForSurvivor.map((b) => b.id).sort()).toEqual(
      [dedupBarrierId, repointBarrierId].sort(),
    );
    for (const b of activeForSurvivor) {
      const matchingTargets = b.targets.filter(
        (t) => t.targetType === 'person' && t.targetId === survivorPersonId,
      );
      expect(matchingTargets).toHaveLength(1);
    }

    const partyRepo = getPartyRepository();
    expect(await partyRepo.getPersonById(ctx3, survivorPersonId, { viewerId: 'P-000001' })).toBeNull();
    expect(await partyRepo.getPersonById(ctx3, survivorPersonId, { viewerId: 'P-000003' })).not.toBeNull();
    const repointedDoc = await docRepo.getDocumentById(ctx3, mergedDocId, {
      includeRestricted: true,
    });
    expect(repointedDoc?.primaryClientId).toBe(survivorPersonId);
  });

  it('party_merge_refused_without_barrier_manage', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const docRepo = new TenantDocumentRepository();
    const partyRepo = getPartyRepository();

    let cleanSurvId = '';
    const missingOrgId = 'O-MISSING-999999';
    let walledSurvId = '';
    let walledMergedId = '';
    const walledDocId = 'DOC-S109B-ATOMIC-GUARD';

    await runAsActionActor(
      'P-000003',
      async () => {
        cleanSurvId = (
          (await saveOrganisationAction({ legalName: 'Missing Oracle Clean Org' }, {})) as {
            organisation: Organisation;
          }
        ).organisation.id;
        walledSurvId = (
          (await saveOrganisationAction({ legalName: 'Atomic Merge Survivor Org' }, {})) as {
            organisation: Organisation;
          }
        ).organisation.id;
        walledMergedId = (
          (await saveOrganisationAction({ legalName: 'Atomic Merge Target Org' }, {})) as {
            organisation: Organisation;
          }
        ).organisation.id;

        await createInformationBarrierAction({
          name: 'Merge Protection Wall',
          reason: 'Require allow + barrier:manage + MFA on merge',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: walledMergedId }],
          principals: [
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000001', effect: 'allow' },
          ],
        });

        await docRepo.putDocument(ctx3, {
          id: walledDocId,
          tenantId: ctx3.tenantId,
          templateId: 'TPL-S109B',
          templateVersionId: 'TPLV-S109B',
          templateVersionNumber: 1,
          title: 'Pre-Merge Protected Document',
          fileName: 'pre-merge.docx',
          documentType: 'letter',
          templateName: 'TPL-S109B',
          outputFormat: 'docx',
          mimeType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 64,
          fileSha256: 'def456',
          storageProvider: 'local-fs',
          storageKey: 'docs/pre-merge.docx',
          primaryClientId: walledMergedId,
          generatedByUserId: 'P-000003',
          generatedAt: '2026-11-15T10:00:00.000Z',
          isDeleted: false,
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // Capture exact missing-record response shape
    const missingDenial = await runAsActionActor(
      'P-000003',
      () => mergeRecordsAction('organisation', cleanSurvId, missingOrgId),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    expect(isActionDenied(missingDenial)).toBe(true);
    expect((missingDenial as { code: string; message: string }).code).toBe('FORBIDDEN');
    expect((missingDenial as { message: string }).message).toBe('Record not found for merge.');

    // 1. Allowed on barrier (P-000001), holds record:merge via admin, lacks barrier:manage -> identical denial & 0 doc mutations
    const noManageDenial = await runAsActionActor(
      'P-000001',
      () => mergeRecordsAction('organisation', walledSurvId, walledMergedId),
      { roles: ['admin', 'partner'], mfaVerified: true },
    );
    expect(isActionDenied(noManageDenial)).toBe(true);
    expect((noManageDenial as { code: string; message: string }).code).toBe(
      (missingDenial as { code: string }).code,
    );
    expect((noManageDenial as { message: string }).message).toBe(
      (missingDenial as { message: string }).message,
    );

    // 2. Holds barrier:manage + allow (P-000003), but mfaVerified: false -> identical denial & 0 doc mutations
    const noMfaDenial = await runAsActionActor(
      'P-000003',
      () => mergeRecordsAction('organisation', walledSurvId, walledMergedId),
      { roles: ['risk_compliance', 'partner'], mfaVerified: false },
    );
    expect(isActionDenied(noMfaDenial)).toBe(true);
    expect((noMfaDenial as { code: string; message: string }).code).toBe('FORBIDDEN');
    expect((noMfaDenial as { message: string }).message).toBe('Record not found for merge.');

    // 3. Repository directly throws NOT_FOUND when barrierMergeAuth.canManageBarriersWithMfa is false
    await expect(
      partyRepo.executeMergeInTransaction(ctx3, {
        recordType: 'organisation',
        survivorId: walledSurvId,
        mergedId: walledMergedId,
        barrierMergeAuth: {
          actorId: 'P-000001',
          canManageBarriersWithMfa: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Document and merged org remain completely untouched!
    const docAfterRefusal = await docRepo.getDocumentById(ctx3, walledDocId, {
      includeRestricted: true,
    });
    expect(docAfterRefusal?.primaryClientId).toBe(walledMergedId);
    const mergedAfterRefusal = await partyRepo.getOrganisationById<Organisation>(
      ctx3,
      walledMergedId,
      { includeRestricted: true },
    );
    expect(mergedAfterRefusal?.mergedIntoId).toBeNull();
  });

  it('preview_client_barrier_impact_counts_only_and_refuses_admin', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const iqRepo = getIntakeQuoteRepository();

    const previewOrgId = 'ORG-S109B-PREVIEW-1';
    const bystanderOrgId = 'ORG-S109B-PREV-CLEAN';
    await partyRepo.putOrganisation(
      ctx3,
      makeClientOrganisation(previewOrgId, 'Preview Impact Holdings Ltd'),
    );
    await partyRepo.putOrganisation(
      ctx3,
      makeClientOrganisation(bystanderOrgId, 'Bystander Org Ltd'),
    );

    const secretTitleDirect = 'Secret Pre-Barriered Matter Title Never Shown';
    const secretTitleJoint = 'Joint Client Cascaded Matter Title Never Shown';
    const closedTitle = 'Closed Matter Title Never Shown';

    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: 'M-S109B-PREV-1',
        matterNumber: 'NLF-PREV-1',
        title: secretTitleDirect,
        clientId: previewOrgId,
        responsiblePartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000002',
        teamMemberIds: ['P-000001', 'P-000002'],
      }),
      { expectedRowVersion: null },
    );
    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: 'M-S109B-PREV-2',
        matterNumber: 'NLF-PREV-2',
        title: secretTitleJoint,
        clientId: bystanderOrgId,
        additionalClientIds: [previewOrgId],
        supervisingPartnerId: 'P-000006',
        teamMemberIds: ['P-000006', 'P-000039'],
      }),
      { expectedRowVersion: null },
    );
    await matterRepo.putMatter(
      ctx3,
      {
        ...makeMinimalMatter({
          id: 'M-S109B-PREV-CLOSED',
          matterNumber: 'NLF-PREV-C',
          title: closedTitle,
          clientId: previewOrgId,
          responsiblePartnerId: 'P-000005',
          teamMemberIds: ['P-000005'],
        }),
        closedAt: '2026-10-01T00:00:00.000Z',
        matterStatusId: 'matter_status.closed',
      },
      { expectedRowVersion: null },
    );
    await matterRepo.putMatter(
      ctx3,
      {
        ...makeMinimalMatter({
          id: 'M-S109B-PREV-STAFF',
          matterNumber: 'NLF-PREV-S',
          title: 'Staff Matter Title Never Shown',
          clientId: previewOrgId,
          responsiblePartnerId: 'P-000008',
          leadFeeEarnerId: 'P-000008',
          teamMemberIds: ['P-000008'],
        }),
        isStaffMatter: true,
        restrictedAccessUserIds: ['P-000008'],
      },
      { expectedRowVersion: null },
    );

    const hiddenPreviewOrgId = 'ORG-S109B-PREV-HIDDEN';
    const hiddenPreviewPerId = 'PER-S109B-PREV-HIDDEN';
    await partyRepo.putOrganisation(
      ctx3,
      makeClientOrganisation(hiddenPreviewOrgId, 'Hidden Preview Client Org Ltd'),
    );
    await partyRepo.putPerson(
      ctx3,
      makeClientPerson({
        id: hiddenPreviewPerId,
        firstName: 'Hidden',
        surname: 'Previewer',
        email: 'hidden-previewer@example.invalid',
      }),
    );

    // Pre-existing barrier excluding P-000003 from M-S109B-PREV-1 must still be counted without leaking its title/ID
    const barrierRepo = new TenantInformationBarrierRepository();
    await barrierRepo.withTenantTransaction(ctx3, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctx3, {
        name: 'Pre-Existing Matter Wall',
        reason: 'Exclude P-000003 from seeing M-S109B-PREV-1 title',
        sourceKind: 'manual',
        createdByPersonId: 'P-000038',
        approvedByPersonId: 'P-000038',
        targets: [{ targetType: 'matter', targetId: 'M-S109B-PREV-1' }],
        principals: [{ personId: 'P-000001', effect: 'allow' }],
      }),
    );
    await barrierRepo.withTenantTransaction(ctx3, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctx3, {
        name: 'Hidden Preview Client Wall',
        reason: 'Hide target clients from P-000003 impact preview',
        sourceKind: 'manual',
        createdByPersonId: 'P-000001',
        approvedByPersonId: 'P-000001',
        targets: [
          { targetType: 'organisation', targetId: hiddenPreviewOrgId },
          { targetType: 'person', targetId: hiddenPreviewPerId },
        ],
        principals: [{ personId: 'P-000001', effect: 'allow' }],
      }),
    );

    const seed = loadCommittedSeedStore();
    const enqTemplate = structuredClone(seed.enquiries[0]!);
    await iqRepo.putEnquiry(ctx3, {
      ...enqTemplate,
      id: 'ENQ-S109B-PREV-1',
      linkedOrganisationId: previewOrgId,
      convertedMatterId: null,
      status: 'New',
    });
    const qTemplate = structuredClone(seed.quotes[0]!);
    await iqRepo.putQuote(ctx3, {
      ...qTemplate,
      id: 'QTE-S109B-PREV-1',
      linkedOrganisationId: previewOrgId,
      convertedMatterId: null,
      status: 'Sent',
    });

    // Mark P-000039 as leaver so suggestAllowPersonIds excludes non-working leavers
    const p39 = (await partyRepo.getPersonById<Person>(ctx3, 'P-000039', {
      includeRestricted: true,
    }))!;
    await partyRepo.putPerson(ctx3, {
      ...p39,
      employment: p39.employment ? { ...p39.employment, status: 'Leaver' } : p39.employment,
    });

    await runAsActionActor(
      'P-000003',
      async () => {
        const preview = await previewClientBarrierImpactAction({
          targetType: 'organisation',
          targetIds: [previewOrgId],
          excludeDenyPersonIds: ['P-000002'],
        });
        expect((preview as { ok: boolean }).ok).toBe(true);
        if ('ok' in preview && preview.ok) {
          expect(preview.matterCount).toBe(4);
          expect(preview.enquiryCount).toBe(1);
          expect(preview.quoteCount).toBe(1);
          expect(preview.suggestAllowPersonIds).toEqual(['P-000001', 'P-000006']);
          expect(preview.suggestAllowPersonIds).not.toContain('P-000002');
          expect(preview.suggestAllowPersonIds).not.toContain('P-000039');
          expect(preview.suggestAllowPersonIds).not.toContain('P-000005');
          expect(preview.suggestAllowPersonIds).not.toContain('P-000008');

          const serialised = JSON.stringify(preview);
          expect(serialised).not.toContain(secretTitleDirect);
          expect(serialised).not.toContain(secretTitleJoint);
          expect(serialised).not.toContain(closedTitle);
          expect(serialised).not.toContain('Staff Matter Title Never Shown');
          expect(serialised).not.toContain('M-S109B-PREV-1');
          expect(serialised).not.toContain('M-S109B-PREV-2');
          expect(serialised).not.toContain('M-S109B-PREV-STAFF');
          expect(serialised).not.toContain('ENQ-S109B-PREV-1');
          expect(serialised).not.toContain('QTE-S109B-PREV-1');
        }

        const hiddenOrgPreview = await previewClientBarrierImpactAction({
          targetType: 'organisation',
          targetIds: [hiddenPreviewOrgId],
        });
        expect((hiddenOrgPreview as { ok: boolean }).ok).toBe(false);
        expect((hiddenOrgPreview as { code?: string }).code).toBe('BARRIER_TARGET_INVALID');

        const hiddenPerPreview = await previewClientBarrierImpactAction({
          targetType: 'person',
          targetIds: [hiddenPreviewPerId],
        });
        expect((hiddenPerPreview as { ok: boolean }).ok).toBe(false);
        expect((hiddenPerPreview as { code?: string }).code).toBe('BARRIER_TARGET_INVALID');
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // Restrict P-000004 in PG16 to pure ['admin'] (removing demo managing_partner/risk_compliance roles)
    const huwBefore = (await partyRepo.getPersonById<Person>(ctx3, 'P-000004', {
      includeRestricted: true,
    }))!;
    await partyRepo.putPerson(ctx3, {
      ...huwBefore,
      employeeRoleId: 'employee_role.system_administrator',
      roles: ['admin'],
    });

    // Pure admin (P-000004) and missing MFA rejected
    const adminDenied = await runAsActionActor(
      'P-000004',
      () =>
        previewClientBarrierImpactAction({
          targetType: 'organisation',
          targetIds: [previewOrgId],
        }),
      { roles: ['admin'], mfaVerified: true },
    );
    expect(isActionDenied(adminDenied)).toBe(true);
    expect((adminDenied as { code: string }).code).toBe('FORBIDDEN');

    const mfaDenied = await runAsActionActor(
      'P-000003',
      () =>
        previewClientBarrierImpactAction({
          targetType: 'organisation',
          targetIds: [previewOrgId],
        }),
      { roles: ['risk_compliance', 'partner'], mfaVerified: false },
    );
    expect(isActionDenied(mfaDenied)).toBe(true);
    expect((mfaDenied as { code: string }).code).toBe('MFA_REQUIRED');
  });

  it('client_barrier_lift_recomputes_cascaded_matters', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    resetDocumentStoreSingletonsForTesting();
    const ctx3 = testTenantCtx('P-000003');
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const outboxRepo = new TenantOutboxRepository();
    const keyDateRepo = getKeyDateRepository();

    const orgId = 'ORG-S109B-SIDE-FX';
    const cleanOrgId = 'ORG-S109B-SIDE-CLEAN';
    await partyRepo.putOrganisation(
      ctx3,
      makeClientOrganisation(orgId, 'Lifecycle Side-Effects Client Plc'),
    );
    await partyRepo.putOrganisation(
      ctx3,
      makeClientOrganisation(cleanOrgId, 'Joint Side-Effects Primary Org Plc'),
    );

    const matterPrimaryId = 'M-S109B-SFX-PRIM';
    const matterJointId = 'M-S109B-SFX-JOINT';
    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: matterPrimaryId,
        matterNumber: 'NLF-SFX-1',
        title: 'Side-Effect Primary Client Matter',
        clientId: orgId,
        responsiblePartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000002',
        teamMemberIds: ['P-000001', 'P-000002', 'P-000003'],
      }),
      { expectedRowVersion: null },
    );
    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: matterJointId,
        matterNumber: 'NLF-SFX-2',
        title: 'Side-Effect Additional Client Matter',
        clientId: cleanOrgId,
        additionalClientIds: [orgId],
        responsiblePartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000002',
        teamMemberIds: ['P-000001', 'P-000002', 'P-000003'],
      }),
      { expectedRowVersion: null },
    );

    // Provision SharePoint mock folders on both cascaded matters
    await runAsActionActor(
      'P-000001',
      async () => {
        await ensureMatterDocumentStoreProvisioned(matterPrimaryId, 'P-000001');
        await ensureMatterDocumentStoreProvisioned(matterJointId, 'P-000001');
      },
      { roles: ['partner', 'fee_earner'], mfaVerified: true },
    );

    // Queue pending internal outbox rows targeting primary matter, joint matter, and the client organisation directly
    await outboxRepo.clearTenantData(ctx3);
    const outboxDirectClient = await outboxRepo.enqueueEmail(ctx3, {
      idempotencyKey: 's109b-sfx-org-direct',
      templateKey: 'notification.task_assigned',
      recipients: { to: ['p2@notalawfirm.example'] },
      subject: 'Direct Client Task Internal Alert',
      htmlBody: '<p>Alert</p>',
      textBody: 'Alert',
      recipientPersonId: 'P-000002',
      targetOrganisationId: orgId,
      nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const outboxJointMatter = await outboxRepo.enqueueEmail(ctx3, {
      idempotencyKey: 's109b-sfx-joint-matter',
      templateKey: 'notification.task_due_soon',
      recipients: { to: ['p2@notalawfirm.example'] },
      subject: 'Joint Matter Internal Alert',
      htmlBody: '<p>Due</p>',
      textBody: 'Due',
      matterId: matterJointId,
      recipientPersonId: 'P-000002',
      nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
    });

    // Pre-synced Outlook events on key dates across BOTH cascaded matters
    const kdPrimary = makeSampleKeyDate({
      id: 'KD-S109B-SFX-1',
      matterId: matterPrimaryId,
      title: 'Primary Cascaded Key Date',
    });
    const kdJoint = makeSampleKeyDate({
      id: 'KD-S109B-SFX-2',
      matterId: matterJointId,
      title: 'Joint Cascaded Key Date',
    });
    await keyDateRepo.putKeyDate(ctx3, kdPrimary, { expectedVersion: null });
    await keyDateRepo.putKeyDate(ctx3, kdJoint, { expectedVersion: null });
    await keyDateRepo.putCalendarSync(ctx3, {
      keyDateId: kdPrimary.id,
      state: 'synced',
      externalEvents: [{ target: 'person:P-000002', eventId: 'evt-sfx-prim' }],
      lastSyncedAt: '2026-11-15T10:00:00.000Z',
      attempts: 1,
    });
    await keyDateRepo.putCalendarSync(ctx3, {
      keyDateId: kdJoint.id,
      state: 'synced',
      externalEvents: [{ target: 'person:P-000002', eventId: 'evt-sfx-joint' }],
      lastSyncedAt: '2026-11-15T10:00:00.000Z',
      attempts: 1,
    });

    const deletedCalendarEvents: Array<{ target: string; eventId: string }> = [];
    const upsertedCalendarPayloads: Array<{ target: string }> = [];
    const calendarSpyAdapter: MicrosoftGraphCalendarAdapter = {
      credentialSource: 'managed_identity',
      isConfigured: true,
      upsertEvent: async (input) => {
        upsertedCalendarPayloads.push({ target: input.target });
        return { eventId: input.existingEventId ?? `evt-new-${upsertedCalendarPayloads.length}` };
      },
      deleteEvent: async (input) => {
        deletedCalendarEvents.push(input);
      },
    };
    const setPermissionsSpy = vi.spyOn(
      SharePointDocumentStoreProvider.prototype,
      'setPermissions',
    );

    const createRes = await runAsActionActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'Client Lifecycle Side Effects Wall',
            reason: 'Trigger SP, calendar & outbox across client_id and additional_client_ids',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'organisation', targetId: orgId }],
            principals: [
              { personId: 'P-000003', effect: 'allow' },
              { personId: 'P-000001', effect: 'allow' },
            ],
          },
          'P-000003',
          {
            mfaVerified: true,
            calendarAdapter: calendarSpyAdapter,
          },
        ),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    expect((createRes as { ok: boolean }).ok).toBe(true);
    await flushDocumentLifecycleSyncForTesting();

    const createdBarrier = (createRes as { ok: true; barrier: InformationBarrierView }).barrier;

    // 1. Outbox dropped_barrier across direct client + cascaded additional_client_ids matter
    expect((await outboxRepo.getOutboxRecordById(ctx3, outboxDirectClient.record.id))?.status).toBe(
      'dropped_barrier',
    );
    expect((await outboxRepo.getOutboxRecordById(ctx3, outboxJointMatter.record.id))?.status).toBe(
      'dropped_barrier',
    );

    // 2. SharePoint setPermissions & Calendar deleteEvent fired for BOTH cascaded matters
    expect(setPermissionsSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(deletedCalendarEvents.map((e) => e.eventId).sort()).toEqual([
      'evt-sfx-joint',
      'evt-sfx-prim',
    ]);

    // 3. Cascaded-only matters never gain direct hasEthicalWall flag
    expect(
      (await matterRepo.getMatterById<Matter>(ctx3, matterPrimaryId, { includeRestricted: true }))
        ?.hasEthicalWall,
    ).toBe(false);
    expect(
      (await matterRepo.getMatterById<Matter>(ctx3, matterJointId, { includeRestricted: true }))
        ?.hasEthicalWall,
    ).toBe(false);

    setPermissionsSpy.mockClear();
    upsertedCalendarPayloads.length = 0;

    // 4. Lifting the client barrier recomputes both cascaded matters again and re-syncs calendar
    const liftRes = await runAsActionActor(
      'P-000003',
      () =>
        liftInformationBarrierRecord(
          {
            barrierId: createdBarrier.id,
            expectedRowVersion: createdBarrier.rowVersion,
            liftReason: 'Transaction completed cleanly',
          },
          'P-000003',
          {
            mfaVerified: true,
            calendarAdapter: calendarSpyAdapter,
          },
        ),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    expect((liftRes as { ok: boolean }).ok).toBe(true);
    await flushDocumentLifecycleSyncForTesting();

    expect(setPermissionsSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(upsertedCalendarPayloads.length).toBeGreaterThanOrEqual(2);
    expect(
      (await matterRepo.getMatterById<Matter>(ctx3, matterPrimaryId, { includeRestricted: true }))
        ?.hasEthicalWall,
    ).toBe(false);
    expect(
      (await matterRepo.getMatterById<Matter>(ctx3, matterJointId, { includeRestricted: true }))
        ?.hasEthicalWall,
    ).toBe(false);
  });

  it('masked_targets_send_no_real_ids', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const docRepo = new TenantDocumentRepository();

    const secretOrgId = 'ORG-S109B-MASKED-ORG';
    const secretPersonId = 'P-S109B-MASKED-PERS';
    const secretMatterId = 'M-S109B-MASKED-MAT';
    const secretDocId = 'DOC-S109B-MASKED-DOC';
    const visibleMatterId = 'M-S109B-VISIBLE-MAT';

    await partyRepo.putOrganisation(
      ctx3,
      makeClientOrganisation(secretOrgId, 'Masked Secret Organisation Plc'),
    );
    await partyRepo.putPerson(
      ctx3,
      makeClientPerson({
        id: secretPersonId,
        firstName: 'Masked',
        surname: 'Secret-Client',
        email: 'masked.client@example.invalid',
      }),
    );
    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: secretMatterId,
        matterNumber: 'NLF-MSK-SECRET',
        title: 'Ultra Secret Project Condor',
        clientId: secretOrgId,
        responsiblePartnerId: 'P-000005',
      }),
      { expectedRowVersion: null },
    );
    await matterRepo.putMatter(
      ctx3,
      makeMinimalMatter({
        id: visibleMatterId,
        matterNumber: 'NLF-MSK-VIS',
        title: 'Visible Anchor Matter',
        clientId: 'ORG-000001',
        responsiblePartnerId: 'P-000003',
        teamMemberIds: ['P-000003', 'P-000049'],
      }),
      { expectedRowVersion: null },
    );
    await docRepo.putDocument(ctx3, {
      id: secretDocId,
      tenantId: ctx3.tenantId,
      templateId: 'TPL-S109B',
      templateVersionId: 'TPLV-S109B',
      templateVersionNumber: 1,
      title: 'Confidential Settlement Advice',
      fileName: 'condor-settlement.docx',
      documentType: 'letter',
      templateName: 'TPL-S109B',
      outputFormat: 'docx',
      mimeType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 96,
      fileSha256: 'hashmask1',
      storageProvider: 'local-fs',
      storageKey: 'docs/condor-settlement.docx',
      primaryMatterId: visibleMatterId,
      generatedByUserId: 'P-000005',
      generatedAt: '2026-11-15T10:00:00.000Z',
      isDeleted: false,
    });

    // P-000003 holds allow on B_ALL targeting all 4 inaccessible targets + visibleMatterId (sourceMatterId=secretMatterId)
    let multiBarrierId = '';
    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await createInformationBarrierAction({
          name: 'Mixed Masking Barrier',
          reason: 'Verify Suggestion 4 across all 4 target types',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'matter', targetId: visibleMatterId },
            { targetType: 'matter', targetId: secretMatterId },
            { targetType: 'person', targetId: secretPersonId },
            { targetType: 'organisation', targetId: secretOrgId },
            { targetType: 'document', targetId: secretDocId },
          ],
          principals: [
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000049', effect: 'allow' },
          ],
        });
        expect((res as { ok: boolean }).ok).toBe(true);
        multiBarrierId = (res as { barrier: { id: string } }).barrier.id;

        // Place another barrier excluding P-000049 from the 4 secret targets only
        await createInformationBarrierAction({
          name: 'Exclusion Mask Overlay',
          reason: 'Exclude P-000049 from the 4 secret targets',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'matter', targetId: secretMatterId },
            { targetType: 'person', targetId: secretPersonId },
            { targetType: 'organisation', targetId: secretOrgId },
            { targetType: 'document', targetId: secretDocId },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // Set source_matter_id on multiBarrierId to secretMatterId to verify sourceMatterId masking too
    const barrierRepo = new TenantInformationBarrierRepository();
    await barrierRepo.withTenantTransaction(ctx3, (tx) =>
      tx.query(
        `UPDATE public.information_barriers SET source_matter_id = $3 WHERE tenant_id = $1 AND id = $2`,
        [ctx3.tenantId, multiBarrierId, secretMatterId],
      ),
    );

    // Mark P-000039 as leaver so we also check former-employee exclusion in searchBarrierTargetsAction
    const p39 = (await partyRepo.getPersonById<Person>(ctx3, 'P-000039', {
      includeRestricted: true,
    }))!;
    await partyRepo.putPerson(ctx3, {
      ...p39,
      employment: p39.employment ? { ...p39.employment, status: 'Leaver' } : p39.employment,
    });

    await runAsActionActor(
      'P-000049',
      async () => {
        const listRes = await listInformationBarriersAction({ status: 'active' });
        const detailRes = await getInformationBarrierDetailAction(multiBarrierId);
        const pageData = await loadBarriersPageData('P-000049');

        for (const payload of [listRes, detailRes, pageData]) {
          const serialised = JSON.stringify(payload);
          expect(serialised).not.toContain(secretMatterId);
          expect(serialised).not.toContain(secretPersonId);
          expect(serialised).not.toContain(secretOrgId);
          expect(serialised).not.toContain(secretDocId);
          expect(serialised).not.toContain('Ultra Secret Project Condor');
          expect(serialised).not.toContain('Masked Secret Organisation');
          expect(serialised).not.toContain('Confidential Settlement Advice');
          expect(serialised).toContain(BARRIER_MASKED_TARGET_LABEL);
        }

        expect((detailRes as { ok: true; barrier: InformationBarrierView }).barrier.sourceMatterId).toBeNull();
        const detailBarrier = (detailRes as { ok: true; barrier: InformationBarrierView }).barrier;
        const detailTargets = detailBarrier.targets;
        const maskedTargets = detailTargets.filter((t) => !t.isAccessible);
        expect(maskedTargets).toHaveLength(4);
        for (const mt of maskedTargets) {
          expect(mt.targetId).toBeNull();
          expect(typeof mt.maskedToken).toBe('string');
          expect(mt.maskedToken!.startsWith('btok_')).toBe(true);
        }

        // Valid maskedToken round-trips cleanly when updating an unrelated property (allow-list addition)
        const roundTripUpdate = await updateInformationBarrierAction({
          barrierId: multiBarrierId,
          expectedRowVersion: detailBarrier.rowVersion,
          name: detailBarrier.name,
          reason: 'Updated reason preserving masked targets via tokens',
          targets: detailTargets.map((t) =>
            t.isAccessible
              ? { targetType: t.targetType, targetId: t.targetId! }
              : { targetType: t.targetType, maskedToken: t.maskedToken! },
          ),
          principals: [
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000049', effect: 'allow' },
          ],
        });
        expect((roundTripUpdate as { ok: boolean }).ok).toBe(true);
        const versionAfterRoundTrip = (
          roundTripUpdate as { ok: true; barrier: InformationBarrierView }
        ).barrier.rowVersion;

        // Tampered, wrong-target-type, and cross-barrier maskedTokens are refused
        const firstMasked = maskedTargets[0]!;
        const tamperedToken = `${firstMasked.maskedToken!.slice(0, -4)}AAAA`;
        const tamperedUpdate = await updateInformationBarrierAction({
          barrierId: multiBarrierId,
          expectedRowVersion: versionAfterRoundTrip,
          name: detailBarrier.name,
          reason: detailBarrier.reason,
          targets: [{ targetType: firstMasked.targetType, maskedToken: tamperedToken }],
          principals: [{ personId: 'P-000049', effect: 'allow' }],
        });
        expect((tamperedUpdate as { ok: boolean }).ok).toBe(false);

        const wrongTypeUpdate = await updateInformationBarrierAction({
          barrierId: multiBarrierId,
          expectedRowVersion: versionAfterRoundTrip,
          name: detailBarrier.name,
          reason: detailBarrier.reason,
          targets: [
            {
              targetType: firstMasked.targetType === 'person' ? 'organisation' : 'person',
              maskedToken: firstMasked.maskedToken!,
            },
          ],
          principals: [{ personId: 'P-000049', effect: 'allow' }],
        });
        expect((wrongTypeUpdate as { ok: boolean }).ok).toBe(false);

        // Search action caps <= 25, omits secret targets and excludes active + former employees for 'person'
        const searchDocs = await searchBarrierTargetsAction({
          targetType: 'document',
          query: '',
          limit: 100,
        });
        expect((searchDocs as { ok: true; items: readonly BarrierTargetSearchItem[] }).ok).toBe(true);
        const docItems = (
          searchDocs as { ok: true; items: readonly BarrierTargetSearchItem[] }
        ).items;
        expect(docItems.length).toBeLessThanOrEqual(25);
        expect(docItems.some((d) => d.targetId === secretDocId)).toBe(false);

        const searchPeopleActive = await searchBarrierTargetsAction({
          targetType: 'person',
          query: 'Alice',
          limit: 25,
        });
        const activePeopleItems = (
          searchPeopleActive as { ok: true; items: readonly BarrierTargetSearchItem[] }
        ).items;
        expect(activePeopleItems.some((p) => p.targetId === 'P-000002')).toBe(false);

        const searchPeopleLeaver = await searchBarrierTargetsAction({
          targetType: 'person',
          query: p39.surname,
          limit: 25,
        });
        const leaverItems = (
          searchPeopleLeaver as { ok: true; items: readonly BarrierTargetSearchItem[] }
        ).items;
        expect(leaverItems.some((p) => p.targetId === 'P-000039')).toBe(false);
        expect(leaverItems.some((p) => p.targetId === secretPersonId)).toBe(false);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // Cross-actor token replay (P-000003 submitting P-000049's maskedToken) is rejected!
    const p49Detail = await runAsActionActor(
      'P-000049',
      () => getInformationBarrierDetailAction(multiBarrierId),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    const p49Barrier = (
      p49Detail as { ok: true; barrier: InformationBarrierView }
    ).barrier;
    const p49Token = p49Barrier.targets.find((t) => !t.isAccessible)!;
    const crossActorReplay = await runAsActionActor(
      'P-000003',
      () =>
        updateInformationBarrierAction({
          barrierId: multiBarrierId,
          expectedRowVersion: p49Barrier.rowVersion,
          name: p49Barrier.name,
          reason: p49Barrier.reason,
          targets: [{ targetType: p49Token.targetType, maskedToken: p49Token.maskedToken! }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        }),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    expect((crossActorReplay as { ok: boolean }).ok).toBe(false);

    // Cross-barrier token replay (submitting multiBarrierId's token when updating a different barrier) is rejected!
    const secondBarrierCreate = await runAsActionActor(
      'P-000049',
      () =>
        createInformationBarrierAction({
          name: 'Second Anchor Barrier',
          reason: 'Target for cross-barrier token replay test',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: visibleMatterId }],
          principals: [{ personId: 'P-000049', effect: 'allow' }],
        }),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    expect((secondBarrierCreate as { ok: boolean }).ok).toBe(true);
    const secondBarrier = (
      secondBarrierCreate as { ok: true; barrier: InformationBarrierView }
    ).barrier;
    const crossBarrierReplay = await runAsActionActor(
      'P-000049',
      () =>
        updateInformationBarrierAction({
          barrierId: secondBarrier.id,
          expectedRowVersion: secondBarrier.rowVersion,
          name: secondBarrier.name,
          reason: secondBarrier.reason,
          targets: [{ targetType: p49Token.targetType, maskedToken: p49Token.maskedToken! }],
          principals: [{ personId: 'P-000049', effect: 'allow' }],
        }),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    expect((crossBarrierReplay as { ok: boolean }).ok).toBe(false);

    // Cross-tenant token replay fails closed (sealed for not-a-law-firm, replayed in tenant-alpha)
    const originalCfg = getActiveTenantConfiguration();
    const alphaTokenCtx = makeIsolatedCtx('tenant-alpha', 'P-000049');
    const alphaTokenCfg = loadAndValidateTenantConfig(
      {
        ...notALawFirmConfig,
        tenantId: 'tenant-alpha',
        hostingMode: 'multi_tenant',
        authentication: { requireMfaForSignIn: false },
      },
      undefined,
      'test',
    ) as TenantConfiguration;
    const p49Template = (await partyRepo.getPersonById<Person>(ctx3, 'P-000049', {
      includeRestricted: true,
    }))!;
    await partyRepo.putPerson(alphaTokenCtx, p49Template);
    setActiveTenantConfigForTesting(alphaTokenCfg as unknown as Record<string, unknown>);
    try {
      const crossTenantReplay = await updateInformationBarrierRecord(
        {
          barrierId: multiBarrierId,
          expectedRowVersion: p49Barrier.rowVersion,
          name: p49Barrier.name,
          reason: p49Barrier.reason,
          targets: [{ targetType: p49Token.targetType, maskedToken: p49Token.maskedToken! }],
          principals: [{ personId: 'P-000049', effect: 'allow' }],
        },
        'P-000049',
        {
          tenantCtx: alphaTokenCtx,
          mfaVerified: true,
        },
      );
      expect((crossTenantReplay as { ok: boolean }).ok).toBe(false);
    } finally {
      setActiveTenantConfigForTesting(originalCfg as unknown as Record<string, unknown>);
    }
  });

  it('Two-tenant PG16 isolation across person, organisation, document, barrier, preview, search, prior matters and client rate overrides (Rule 9)', async () => {
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const docRepo = new TenantDocumentRepository();

    const ctxAlpha = makeIsolatedCtx('tenant-alpha', 'P-ALPHA-RC');
    const ctxBravo = makeIsolatedCtx('tenant-bravo', 'P-BRAVO-RC');

    await barrierRepo.clearTenantData(ctxAlpha);
    await barrierRepo.clearTenantData(ctxBravo);

    const pAlpha = makeClientPerson({
      id: 'P-SHARED-CLIENT-99',
      firstName: 'Alpha',
      surname: 'Confidential',
      email: 'alpha@client.example.invalid',
    });
    const pBravo = makeClientPerson({
      id: 'P-SHARED-CLIENT-99',
      firstName: 'Bravo',
      surname: 'Confidential',
      email: 'bravo@client.example.invalid',
    });
    await partyRepo.putPerson(ctxAlpha, pAlpha);
    await partyRepo.putPerson(ctxBravo, pBravo);

    const orgAlpha = makeClientOrganisation('ORG-SHARED-99', 'Alpha Sovereign Ltd');
    const orgBravo = makeClientOrganisation('ORG-SHARED-99', 'Bravo Sovereign Ltd');
    await partyRepo.putOrganisation(ctxAlpha, orgAlpha);
    await partyRepo.putOrganisation(ctxBravo, orgBravo);

    await partyRepo.putPerson(ctxAlpha, {
      ...makeClientPerson({
        id: 'P-ALPHA-RC',
        firstName: 'Rita',
        surname: 'AlphaRisk',
        email: 'rita@alpha.example.invalid',
      }),
      isEmployee: true,
    });
    await partyRepo.putPerson(ctxAlpha, {
      ...makeClientPerson({
        id: 'P-ALPHA-APPROVER',
        firstName: 'Pat',
        surname: 'AlphaPartner',
        email: 'pat@alpha.example.invalid',
      }),
      isEmployee: true,
    });
    await partyRepo.putPerson(ctxBravo, {
      ...makeClientPerson({
        id: 'P-BRAVO-RC',
        firstName: 'Bev',
        surname: 'BravoRisk',
        email: 'bev@bravo.example.invalid',
      }),
      isEmployee: true,
      roles: ['risk_compliance', 'partner'],
    });

    await matterRepo.putMatter(
      ctxAlpha,
      makeMinimalMatter({
        id: 'M-ALPHA-99',
        matterNumber: 'A-099',
        title: 'Alpha Client Barrier Matter',
        clientId: orgAlpha.id,
        responsiblePartnerId: 'P-ALPHA-APPROVER',
      }),
      { expectedRowVersion: null },
    );
    await docRepo.putDocument(ctxAlpha, {
      id: 'DOC-SHARED-99',
      tenantId: ctxAlpha.tenantId,
      templateId: 'TPL-A',
      templateVersionId: 'TPLV-A',
      templateVersionNumber: 1,
      title: 'Alpha Secret Doc',
      fileName: 'alpha-secret.docx',
      documentType: 'letter',
      templateName: 'TPL-A',
      outputFormat: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 12,
      fileSha256: 'hash-a',
      storageProvider: 'local-fs',
      storageKey: 'docs/alpha-secret.docx',
      primaryMatterId: 'M-ALPHA-99',
      generatedByUserId: 'P-ALPHA-RC',
      generatedAt: '2026-11-15T10:00:00.000Z',
      isDeleted: false,
    });

    const alphaBarrier = await barrierRepo.withTenantTransaction(ctxAlpha, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'Alpha Multi-Target Barrier',
        reason: 'Tenant Alpha secret',
        sourceKind: 'manual',
        createdByPersonId: 'P-ALPHA-RC',
        approvedByPersonId: 'P-ALPHA-APPROVER',
        targets: [
          { targetType: 'person', targetId: pAlpha.id },
          { targetType: 'organisation', targetId: orgAlpha.id },
          { targetType: 'document', targetId: 'DOC-SHARED-99' },
        ],
        principals: [{ personId: 'P-ALPHA-RC', effect: 'allow' }],
      }),
    );

    // Positive control under Tenant Alpha BEFORE switching to Bravo
    const alphaAllowCtx = await barrierRepo.listBarrierContextForTargets(ctxAlpha, 'P-ALPHA-RC', {
      personIds: [pAlpha.id],
      organisationIds: [orgAlpha.id],
      documentIds: ['DOC-SHARED-99'],
    });
    expect(evaluateTargetBarrierAccess(alphaAllowCtx, 'person', pAlpha.id, 'P-ALPHA-RC')).toMatchObject({
      hasActiveBarrier: true,
      allowed: true,
    });
    expect(
      evaluateTargetBarrierAccess(alphaAllowCtx, 'organisation', orgAlpha.id, 'P-ALPHA-RC'),
    ).toMatchObject({ hasActiveBarrier: true, allowed: true });
    expect(
      evaluateTargetBarrierAccess(alphaAllowCtx, 'document', 'DOC-SHARED-99', 'P-ALPHA-RC'),
    ).toMatchObject({ hasActiveBarrier: true, allowed: true });

    const alphaBlockedCtx = await barrierRepo.listBarrierContextForTargets(
      ctxAlpha,
      'P-ALPHA-OTHER',
      {
        personIds: [pAlpha.id],
        organisationIds: [orgAlpha.id],
        documentIds: ['DOC-SHARED-99'],
      },
    );
    expect(
      evaluateTargetBarrierAccess(alphaBlockedCtx, 'person', pAlpha.id, 'P-ALPHA-OTHER'),
    ).toMatchObject({ hasActiveBarrier: true, allowed: false });
    expect(
      evaluateTargetBarrierAccess(alphaBlockedCtx, 'organisation', orgAlpha.id, 'P-ALPHA-OTHER'),
    ).toMatchObject({ hasActiveBarrier: true, allowed: false });
    expect(
      evaluateTargetBarrierAccess(alphaBlockedCtx, 'document', 'DOC-SHARED-99', 'P-ALPHA-OTHER'),
    ).toMatchObject({ hasActiveBarrier: true, allowed: false });
    expect(
      (await docRepo.getDocumentById(ctxAlpha, 'DOC-SHARED-99', { viewerId: 'P-ALPHA-RC' }))?.id,
    ).toBe('DOC-SHARED-99');
    expect(
      await docRepo.getDocumentById(ctxAlpha, 'DOC-SHARED-99', { viewerId: 'P-ALPHA-OTHER' }),
    ).toBeNull();

    // Tenant Bravo cannot read, update, or lift Tenant Alpha's barrier and sees only Bravo's own same-ID records
    const bravoSamePerson = await partyRepo.getPersonById<Person>(ctxBravo, 'P-SHARED-CLIENT-99', {
      viewerId: 'P-BRAVO-RC',
    });
    expect(bravoSamePerson?.firstName).toBe('Bravo');
    const bravoSameOrg = await partyRepo.getOrganisationById<Organisation>(ctxBravo, 'ORG-SHARED-99', {
      viewerId: 'P-BRAVO-RC',
    });
    expect(bravoSameOrg?.legalName).toBe('Bravo Sovereign Ltd');
    expect(await barrierRepo.getBarrierById(ctxBravo, alphaBarrier.id)).toBeNull();
    expect(await docRepo.getDocumentById(ctxBravo, 'DOC-SHARED-99', { viewerId: 'P-BRAVO-RC' })).toBeNull();
    expect(
      (await docRepo.listDocuments(ctxBravo, { viewerId: 'P-BRAVO-RC' })).some(
        (d) => d.id === 'DOC-SHARED-99' || d.title === 'Alpha Secret Doc',
      ),
    ).toBe(false);

    await expect(
      barrierRepo.withTenantTransaction(ctxBravo, (tx) =>
        barrierRepo.updateBarrierInTx(tx, ctxBravo, {
          barrierId: alphaBarrier.id,
          expectedRowVersion: alphaBarrier.rowVersion,
          name: 'Tampered From Bravo',
          reason: 'Cross-tenant mutation attempt',
          updatedByPersonId: 'P-BRAVO-RC',
          targets: [{ targetType: 'organisation', targetId: orgBravo.id }],
          principals: [{ personId: 'P-BRAVO-RC', effect: 'allow' }],
        }),
      ),
    ).rejects.toMatchObject({
      code: 'BARRIER_NOT_FOUND',
      message: `BARRIER_NOT_FOUND: Information barrier "${alphaBarrier.id}" was not found.`,
    });
    await expect(
      barrierRepo.withTenantTransaction(ctxBravo, (tx) =>
        barrierRepo.liftBarrierInTx(tx, ctxBravo, {
          barrierId: alphaBarrier.id,
          expectedRowVersion: alphaBarrier.rowVersion,
          liftedByPersonId: 'P-BRAVO-RC',
          liftReason: 'Cross-tenant lift attempt',
        }),
      ),
    ).rejects.toMatchObject({
      code: 'BARRIER_NOT_FOUND',
      message: `BARRIER_NOT_FOUND: Information barrier "${alphaBarrier.id}" was not found.`,
    });
    const alphaBarrierAfterTamper = await barrierRepo.getBarrierById(ctxAlpha, alphaBarrier.id);
    expect(alphaBarrierAfterTamper?.status).toBe('active');
    expect(alphaBarrierAfterTamper?.name).toBe('Alpha Multi-Target Barrier');
    expect(alphaBarrierAfterTamper?.targets).toHaveLength(3);

    const bravoCtxCheck = await barrierRepo.listBarrierContextForTargets(ctxBravo, 'P-BRAVO-RC', {
      personIds: [pBravo.id],
      organisationIds: [orgBravo.id],
      documentIds: ['DOC-SHARED-99'],
    });
    expect(evaluateTargetBarrierAccess(bravoCtxCheck, 'person', pBravo.id, 'P-BRAVO-RC').hasActiveBarrier).toBe(
      false,
    );
    expect(
      evaluateTargetBarrierAccess(bravoCtxCheck, 'organisation', orgBravo.id, 'P-BRAVO-RC')
        .hasActiveBarrier,
    ).toBe(false);
    expect(
      evaluateTargetBarrierAccess(bravoCtxCheck, 'document', 'DOC-SHARED-99', 'P-BRAVO-RC')
        .hasActiveBarrier,
    ).toBe(false);

    // Suggestion 9: Action-level cross-tenant probes run inside Tenant Bravo (switching active tenant
    // config for test isolation) fail closed against Alpha IDs and leaks.
    const originalTenantCfg = getActiveTenantConfiguration();
    const bravoTenantCfg = loadAndValidateTenantConfig(
      {
        ...notALawFirmConfig,
        tenantId: 'tenant-bravo',
        hostingMode: 'multi_tenant',
        authentication: { requireMfaForSignIn: false },
      },
      undefined,
      'test',
    ) as TenantConfiguration;
    setActiveTenantConfigForTesting(bravoTenantCfg as unknown as Record<string, unknown>);
    try {
      await runAsActionActor(
        'P-BRAVO-RC',
        async () => {
          const bravoPreviewSameId = await previewClientBarrierImpactAction({
            targetType: 'organisation',
            targetIds: [orgAlpha.id],
          });
          expect(bravoPreviewSameId).toMatchObject({
            ok: true,
            matterCount: 0,
            enquiryCount: 0,
            quoteCount: 0,
            suggestAllowPersonIds: [],
          });

          const bravoPreviewMissing = await previewClientBarrierImpactAction({
            targetType: 'organisation',
            targetIds: ['ORG-ALPHA-ONLY-99'],
          });
          expect((bravoPreviewMissing as { ok: boolean }).ok).toBe(false);
          expect((bravoPreviewMissing as { code?: string }).code).toBe('BARRIER_TARGET_INVALID');

          const bravoPrior = await listClientPriorMattersAction([orgAlpha.id]);
          expect(isActionDenied(bravoPrior)).toBe(false);
          if (!isActionDenied(bravoPrior)) {
            expect(bravoPrior.matters.some((m) => m.id === 'M-ALPHA-99')).toBe(false);
          }

          const bravoDetail = await getInformationBarrierDetailAction(alphaBarrier.id);
          expect((bravoDetail as { ok: boolean }).ok).toBe(false);
          expect((bravoDetail as { code?: string }).code).toBe('BARRIER_NOT_FOUND');

          const bravoSearchDoc = await searchBarrierTargetsAction({
            targetType: 'document',
            query: 'Alpha Secret Doc',
          });
          expect(
            (bravoSearchDoc as { ok: true; items: readonly BarrierTargetSearchItem[] }).items.some(
              (d) => d.targetId === 'DOC-SHARED-99',
            ),
          ).toBe(false);

          const bravoActionUpdate = await updateInformationBarrierAction({
            barrierId: alphaBarrier.id,
            expectedRowVersion: alphaBarrier.rowVersion,
            name: 'Bravo Action Tamper',
            reason: 'Cross-tenant action update attempt',
            targets: [{ targetType: 'organisation', targetId: orgBravo.id }],
            principals: [{ personId: 'P-BRAVO-RC', effect: 'allow' }],
          });
          expect((bravoActionUpdate as { ok: boolean }).ok).toBe(false);
          expect((bravoActionUpdate as { code?: string }).code).toBe('BARRIER_NOT_FOUND');

          const bravoActionLift = await liftInformationBarrierAction({
            barrierId: alphaBarrier.id,
            expectedRowVersion: alphaBarrier.rowVersion,
            liftReason: 'Cross-tenant action lift attempt',
          });
          expect((bravoActionLift as { ok: boolean }).ok).toBe(false);
          expect((bravoActionLift as { code?: string }).code).toBe('BARRIER_NOT_FOUND');
        },
        { roles: ['risk_compliance', 'partner'], mfaVerified: true, tenantId: 'tenant-bravo' },
      );
    } finally {
      setActiveTenantConfigForTesting(originalTenantCfg as unknown as Record<string, unknown>);
    }

    // Forged TenantContext claim fails closed even if caller passes tenant-alpha ID under wrong claim signature
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          sub: 'P-BRAVO-RC',
          tenantId: 'tenant-alpha',
          roles: ['risk_compliance'],
        } as unknown as Parameters<typeof resolveTenantFromVerifiedToken>[0]['verifiedToken'],
        correlationId: 'corr-forged',
        environment: 'test',
        hostingMode: 'multi_tenant',
      }),
    ).toThrow('TENANCY_AUTH_ERROR: Tenant context can only be resolved from a verified OIDC token.');

    // Real Alpha IDs (ORG-SHARED-99, DOC-SHARED-99, alphaBarrier.id) fail closed in active Demo session
    await resetAllDemoData('P-000003', testDataResetContext());
    await runAsActionActor(
      'P-000003',
      async () => {
        const previewTampered = await previewClientBarrierImpactAction({
          targetType: 'organisation',
          targetIds: [orgAlpha.id],
        });
        expect((previewTampered as { ok: boolean }).ok).toBe(false);

        const priorTampered = await listClientPriorMattersAction([orgAlpha.id]);
        expect(isActionDenied(priorTampered)).toBe(false);
        if (!isActionDenied(priorTampered)) {
          expect(priorTampered.matters).toEqual([]);
        }

        const rateTampered = await listClientRateOverridesAction({
          clientType: 'organisation',
          clientId: orgAlpha.id,
        });
        expect((rateTampered as { overrides: unknown[] }).overrides).toEqual([]);

        const detailTampered = await getInformationBarrierDetailAction(alphaBarrier.id);
        expect((detailTampered as { ok: boolean }).ok).toBe(false);

        const searchClean = await searchBarrierTargetsAction({
          targetType: 'document',
          query: 'Alpha Secret Doc',
        });
        expect(
          (searchClean as { ok: true; items: readonly BarrierTargetSearchItem[] }).items.some(
            (d) => d.targetId === 'DOC-SHARED-99',
          ),
        ).toBe(false);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('R890 extended SQL-vs-TS parity matrix across direct person/organisation/document barriers, client_id & additional_client_ids_json cascades, and linked enquiries/quotes pre- and post-conversion', async () => {
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testTenantCtx('P-000001');
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const iqRepo = getIntakeQuoteRepository();
    const docRepo = new TenantDocumentRepository();
    const kdRepo = getKeyDateRepository();
    const taskRepo = getTaskWorkflowRepository();
    const rbacCfg: RbacConfiguration = await loadEffectiveTenantRbacConfig(ctx);

    await barrierRepo.clearTenantData(ctx);

    const seed = loadCommittedSeedStore();
    const people = await partyRepo.listAllPeople<Person>(ctx, { includeRestricted: true });
    const viewerConfigs = [
      { key: 'allow', personId: 'P-000001', hasRestrictedMatterAccess: false, actorRoles: ['partner'] },
      { key: 'deny', personId: 'P-000002', hasRestrictedMatterAccess: false, actorRoles: ['fee_earner'] },
      { key: 'unlisted_fe', personId: 'P-000006', hasRestrictedMatterAccess: false, actorRoles: ['fee_earner'] },
      { key: 'unlisted_oversight', personId: 'P-000003', hasRestrictedMatterAccess: true, actorRoles: ['risk_compliance', 'partner'] },
      { key: 'managing_partner', personId: 'P-000038', hasRestrictedMatterAccess: true, actorRoles: ['managing_partner', 'partner'] },
    ] as const;

    const extPersonId = 'P-S109B-PAR-CLIENT';
    const cleanOrgId = 'ORG-S109B-PAR-CLEAN';
    const walledOrgId = 'ORG-S109B-PAR-WALLED';
    await partyRepo.putPerson(
      ctx,
      makeClientPerson({
        id: extPersonId,
        firstName: 'Parity',
        surname: 'ShieldedPerson',
        email: 'parity.person@example.invalid',
      }),
    );
    await partyRepo.putOrganisation(ctx, makeClientOrganisation(cleanOrgId, 'Parity Clean Org'));
    await partyRepo.putOrganisation(ctx, makeClientOrganisation(walledOrgId, 'Parity Shielded Org'));

    await barrierRepo.withTenantTransaction(ctx, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctx, {
        name: 'Parity Person Wall',
        reason: 'R890 person parity',
        sourceKind: 'manual',
        createdByPersonId: 'P-000003',
        approvedByPersonId: 'P-000038',
        targets: [{ targetType: 'person', targetId: extPersonId }],
        principals: [
          { personId: 'P-000001', effect: 'allow' },
          { personId: 'P-000002', effect: 'deny' },
        ],
      }),
    );
    await barrierRepo.withTenantTransaction(ctx, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctx, {
        name: 'Parity Org Wall',
        reason: 'R890 org parity',
        sourceKind: 'manual',
        createdByPersonId: 'P-000003',
        approvedByPersonId: 'P-000038',
        targets: [{ targetType: 'organisation', targetId: walledOrgId }],
        principals: [
          { personId: 'P-000001', effect: 'allow' },
          { personId: 'P-000002', effect: 'deny' },
        ],
      }),
    );

    // Also add an allow+deny row on P-000002 via allow + explicit deny in separate barrier
    await barrierRepo.withTenantTransaction(ctx, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctx, {
        name: 'Parity Overlay Allow P2 Deny Test',
        reason: 'P2 has allow here but deny in direct barriers (Case C deny precedence)',
        sourceKind: 'manual',
        createdByPersonId: 'P-000003',
        approvedByPersonId: 'P-000038',
        targets: [
          { targetType: 'person', targetId: extPersonId },
          { targetType: 'organisation', targetId: walledOrgId },
        ],
        principals: [
          { personId: 'P-000001', effect: 'allow' },
          { personId: 'P-000002', effect: 'allow' },
        ],
      }),
    );

    const matterClientCol = makeMinimalMatter({
      id: 'M-S109B-PAR-C1',
      matterNumber: 'NLF-PAR-C1',
      title: 'Parity Client Column Matter',
      clientId: walledOrgId,
      responsiblePartnerId: 'P-000002',
      teamMemberIds: ['P-000001', 'P-000002', 'P-000006'],
    });
    const matterAddlCol = makeMinimalMatter({
      id: 'M-S109B-PAR-C2',
      matterNumber: 'NLF-PAR-C2',
      title: 'Parity Additional Client Column Matter',
      clientId: cleanOrgId,
      additionalClientIds: [extPersonId],
      responsiblePartnerId: 'P-000002',
      teamMemberIds: ['P-000001', 'P-000002', 'P-000006'],
    });
    await matterRepo.putMatter(ctx, matterClientCol, { expectedRowVersion: null });
    await matterRepo.putMatter(ctx, matterAddlCol, { expectedRowVersion: null });

    const docWalledId = 'DOC-S109B-PAR-DIRECT';
    const docRecord: GeneratedDocumentRecord = {
      id: docWalledId,
      tenantId: ctx.tenantId,
      templateId: 'TPL-PAR',
      templateVersionId: 'TPLV-PAR',
      templateVersionNumber: 1,
      title: 'Parity Direct Document',
      fileName: 'parity-direct.docx',
      documentType: 'letter',
      templateName: 'TPL-PAR',
      outputFormat: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 32,
      fileSha256: 'parhash',
      storageProvider: 'local-fs',
      storageKey: 'docs/parity-direct.docx',
      primaryMatterId: 'M-000001',
      generatedByUserId: 'P-000001',
      generatedAt: '2026-11-15T10:00:00.000Z',
      isDeleted: false,
    };
    await docRepo.putDocument(ctx, docRecord);
    await barrierRepo.withTenantTransaction(ctx, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctx, {
        name: 'Parity Direct Document Wall',
        reason: 'R890 doc parity',
        sourceKind: 'manual',
        createdByPersonId: 'P-000003',
        approvedByPersonId: 'P-000038',
        targets: [{ targetType: 'document', targetId: docWalledId }],
        principals: [
          { personId: 'P-000001', effect: 'allow' },
          { personId: 'P-000002', effect: 'deny' },
        ],
      }),
    );

    const enqTemplate = structuredClone(seed.enquiries[0]!);
    const qTemplate = structuredClone(seed.quotes[0]!);
    const preEnq: Enquiry = {
      ...enqTemplate,
      id: 'ENQ-S109B-PAR-PRE',
      status: 'New',
      linkedPersonId: extPersonId,
      linkedOrganisationId: null,
      convertedMatterId: null,
    };
    const postEnq: Enquiry = {
      ...enqTemplate,
      id: 'ENQ-S109B-PAR-POST',
      status: 'Converted',
      linkedPersonId: null,
      linkedOrganisationId: cleanOrgId,
      convertedMatterId: matterAddlCol.id,
    };
    const preQuote: Quote = {
      ...qTemplate,
      id: 'QTE-S109B-PAR-PRE',
      status: 'Sent',
      linkedPersonId: null,
      linkedOrganisationId: walledOrgId,
      linkedEnquiryId: null,
      convertedMatterId: null,
    };
    const postQuote: Quote = {
      ...qTemplate,
      id: 'QTE-S109B-PAR-POST',
      status: 'Accepted',
      linkedPersonId: null,
      linkedOrganisationId: cleanOrgId,
      linkedEnquiryId: postEnq.id,
      convertedMatterId: matterAddlCol.id,
    };
    await iqRepo.putEnquiry(ctx, preEnq);
    await iqRepo.putEnquiry(ctx, postEnq);
    await iqRepo.putQuote(ctx, preQuote);
    await iqRepo.putQuote(ctx, postQuote);

    const preEnqKd = makeSampleKeyDate({
      id: 'KD-S109B-PAR-ENQ',
      matterId: undefined,
      enquiryId: preEnq.id,
      title: 'Parity Barriered Enquiry Key Date',
    });
    await kdRepo.putKeyDate(ctx, preEnqKd, { expectedVersion: null });
    let enqKdFieldTask!: Task;
    let enqKdRecordTask!: Task;
    await runAsActionActor(
      'P-000001',
      async () => {
        const tfRes = await saveTaskRecord(
          {
            title: 'Parity Field-Linked Enquiry KeyDate Task',
            dueAt: '2026-12-20',
            assignedTeamId: 'TM-000009',
            assignedPersonId: null,
            linkedKeyDateId: preEnqKd.id,
            linkedRecords: [],
          },
          'P-000001',
        );
        expect(isActionDenied(tfRes)).toBe(false);
        enqKdFieldTask = tfRes.task!;

        const trBase = await saveTaskRecord(
          {
            title: 'Parity Record-Linked Enquiry KeyDate Task',
            dueAt: '2026-12-20',
            assignedTeamId: 'TM-000009',
            assignedPersonId: null,
            linkedRecords: [],
          },
          'P-000001',
        );
        expect(isActionDenied(trBase)).toBe(false);
        enqKdRecordTask = {
          ...trBase.task!,
          linkedKeyDateId: null,
          linkedRecords: [{ recordType: 'key_date' as never, recordId: preEnqKd.id }],
        };
        await taskRepo.putTask(ctx, enqKdRecordTask);
      },
      { roles: ['partner', 'fee_earner'] },
    );

    const m1Raw = (await matterRepo.getMatterById<Matter>(ctx, 'M-000001', {
      includeRestricted: true,
    }))!;
    const mismatches: string[] = [];

    for (const v of viewerConfigs) {
      const personObj = people.find((p) => p.id === v.personId)!;
      const bCtx: ViewerBarrierContext = await barrierRepo.listBarrierContextForTargets(
        ctx,
        v.personId,
        {
          matterIds: [matterClientCol.id, matterAddlCol.id, 'M-000001'],
          personIds: [extPersonId],
          organisationIds: [walledOrgId, cleanOrgId],
          documentIds: [docWalledId],
        },
      );
      const prelimVis = buildRecordVisibility(null, personObj, {
        tokenRoles: v.actorRoles,
        hiddenKeyDateIds: new Set<string>(),
        barrierContext: bCtx,
        people,
        teams: seed.teams,
        matters: [matterClientCol, matterAddlCol, m1Raw],
        enquiries: [preEnq, postEnq],
        quotes: [preQuote, postQuote],
        rbacConfig: rbacCfg,
      });
      const hiddenKeyDateIds = await kdRepo.listHiddenKeyDateIdsForMattersAndEnquiries(ctx, {
        hiddenMatterIds: prelimVis.hiddenMatterIds,
        hiddenEnquiryIds: prelimVis.hiddenEnquiryIds,
      });
      const vis = buildRecordVisibility(null, personObj, {
        tokenRoles: v.actorRoles,
        hiddenKeyDateIds,
        barrierContext: bCtx,
        people,
        teams: seed.teams,
        matters: [matterClientCol, matterAddlCol, m1Raw],
        enquiries: [preEnq, postEnq],
        quotes: [preQuote, postQuote],
        rbacConfig: rbacCfg,
      });

      // 1. Direct person & organisation targets
      const sqlPersonVisible =
        (await partyRepo.getPersonById(ctx, extPersonId, { viewerId: v.personId })) !== null;
      const tsPersonVisible = canPersonAccessBarrierTarget(
        'person',
        extPersonId,
        v.personId,
        bCtx,
      );
      const expectedAllowed = v.key === 'allow';
      expect(sqlPersonVisible).toBe(expectedAllowed);
      if (sqlPersonVisible !== tsPersonVisible) {
        mismatches.push(`person/${v.key}: sql=${sqlPersonVisible} ts=${tsPersonVisible}`);
      }

      const sqlOrgVisible =
        (await partyRepo.getOrganisationById(ctx, walledOrgId, { viewerId: v.personId })) !== null;
      const tsOrgVisible = canPersonAccessBarrierTarget(
        'organisation',
        walledOrgId,
        v.personId,
        bCtx,
      );
      expect(sqlOrgVisible).toBe(expectedAllowed);
      if (sqlOrgVisible !== tsOrgVisible) {
        mismatches.push(`organisation/${v.key}: sql=${sqlOrgVisible} ts=${tsOrgVisible}`);
      }

      // 2. Direct document target
      const sqlDocVisible =
        (await docRepo.getDocumentById(ctx, docWalledId, {
          viewerId: v.personId,
          hasRestrictedMatterAccess: v.hasRestrictedMatterAccess,
        })) !== null;
      const tsDocVisible = canActorAccessGeneratedDocument(
        {
          id: personObj.id,
          tenantId: ctx.tenantId,
          roles: personObj.roles,
          tokenRoles: v.actorRoles,
          departmentId: personObj.departmentId,
          permissionOverrides: personObj.permissionOverrides,
          documentPermissions: personObj.documentPermissions,
          mfaVerified: true,
        },
        docRecord,
        [m1Raw],
        { rbac: rbacCfg },
        bCtx,
      );
      expect(sqlDocVisible).toBe(expectedAllowed);
      if (sqlDocVisible !== tsDocVisible) {
        mismatches.push(`document/${v.key}: sql=${sqlDocVisible} ts=${tsDocVisible}`);
      }

      // 3. Cascaded matters via client_id and additional_client_ids_json
      for (const mObj of [matterClientCol, matterAddlCol]) {
        const sqlM =
          (await matterRepo.getMatterById(ctx, mObj.id, {
            viewerId: v.personId,
            hasRestrictedMatterAccess: v.hasRestrictedMatterAccess,
          })) !== null;
        const tsM = canAccessMatter(
          {
            context: {
              tenantId: ctx.tenantId,
              correlationId: 'r890-s109b',
              actorId: v.personId,
              actorRoles: [...v.actorRoles],
              mfaVerified: true,
            },
            config: { rbac: rbacCfg },
            actor: { userId: v.personId, roles: [...v.actorRoles] },
          },
          mObj,
          bCtx,
        );
        if (sqlM !== tsM || sqlM !== vis.canViewMatter(mObj)) {
          mismatches.push(`matter(${mObj.id})/${v.key}: sql=${sqlM} ts=${tsM} vis=${vis.canViewMatter(mObj)}`);
        }
        expect(sqlM).toBe(v.key === 'allow');
      }

      // 4. Enquiries & quotes pre- and post-conversion
      for (const enq of [preEnq, postEnq]) {
        const sqlEnq =
          (await iqRepo.getEnquiryById(ctx, enq.id, {
            viewerId: v.personId,
            hasRestrictedMatterAccess: v.hasRestrictedMatterAccess,
          })) !== null;
        const tsEnq = vis.canViewEnquiry(enq);
        if (sqlEnq !== tsEnq) {
          mismatches.push(`enquiry(${enq.id})/${v.key}: sql=${sqlEnq} ts=${tsEnq}`);
        }
        expect(sqlEnq).toBe(v.key === 'allow');
      }
      for (const q of [preQuote, postQuote]) {
        const sqlQ =
          (await iqRepo.getQuoteById(ctx, q.id, {
            viewerId: v.personId,
            hasRestrictedMatterAccess: v.hasRestrictedMatterAccess,
          })) !== null;
        const tsQ = vis.canViewQuote(q);
        if (sqlQ !== tsQ) {
          mismatches.push(`quote(${q.id})/${v.key}: sql=${sqlQ} ts=${tsQ}`);
        }
        expect(sqlQ).toBe(v.key === 'allow');
      }

      // 5. Tasks linked to key dates on barriered enquiry (linkedKeyDateId & key_date linkedRecord)
      const sqlVisibleTasks = await taskRepo.listVisibleTasks<Task>(ctx, v.personId, {
        hasRestrictedMatterAccess: v.hasRestrictedMatterAccess,
      });
      const sqlVisibleTaskIds = new Set(sqlVisibleTasks.map((t) => t.id));
      for (const kdTask of [enqKdFieldTask, enqKdRecordTask]) {
        const sqlTask = sqlVisibleTaskIds.has(kdTask.id);
        const tsTask = vis.canViewTask(kdTask);
        if (sqlTask !== tsTask) {
          mismatches.push(`task(${kdTask.id})/${v.key}: sql=${sqlTask} ts=${tsTask}`);
        }
        expect(sqlTask).toBe(v.key === 'allow');
      }
    }

    expect(mismatches).toEqual([]);
  });

  it('conflict_resync_keeps_barriers_page_targets_and_principals', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const iqRepo = getIntakeQuoteRepository();
    const docRepo = new TenantDocumentRepository();

    await barrierRepo.clearTenantData(ctx);

    const protectedOrgId = 'ORG-R914-CLIENT';
    await partyRepo.putOrganisation(
      ctx,
      makeClientOrganisation(protectedOrgId, 'R914 Protected Org Ltd'),
    );
    await matterRepo.putMatter(
      ctx,
      makeMinimalMatter({
        id: 'M-R914-ORG-MATTER',
        matterNumber: 'R914-ORG-1',
        title: 'R914 Protected Client Matter',
        clientId: protectedOrgId,
        responsiblePartnerId: 'P-000003',
        supervisingPartnerId: 'P-000003',
        leadFeeEarnerId: 'P-000003',
        teamMemberIds: ['P-000003'],
      }),
      { expectedRowVersion: null },
    );

    const orgEnqRes = await runAsActionActor(
      'P-000003',
      () =>
        saveEnquiryRecord(
          {
            takenById: 'P-000003',
            channelId: 'enquiry_channel.phone',
            firstName: 'R914',
            lastName: 'OrgContact',
            callingOnBehalfOf: 'R914 Protected Org Ltd',
            email: 'r914.org@invented.example',
            phone: '029 2010 9140',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R914 Org Enquiry',
            notes: 'Enquiry linked to R914 Protected Org Ltd',
            linkedOrganisationId: protectedOrgId,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003' },
        ),
      { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
    );
    expect(orgEnqRes.errors).toBeUndefined();
    expect(orgEnqRes.enquiry).toBeTruthy();
    const orgEnqId = orgEnqRes.enquiry!.id;

    const orgQuoteRes = await runAsActionActor(
      'P-000003',
      () =>
        saveQuoteRecord(
          {
            clientType: 'existing',
            linkedOrganisationId: protectedOrgId,
            prospectOrganisationName: 'R914 Protected Org Ltd',
            practiceAreaId: 'work_type.real_estate_and_property',
            workTypeSubcategoryId: null,
            scope: 'R914 Org Quote',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1500,
          },
          { byId: 'P-000003' },
        ),
      { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
    );
    expect(orgQuoteRes.error).toBeUndefined();
    expect(orgQuoteRes.quote).toBeTruthy();
    const orgQuoteId = orgQuoteRes.quote!.id;

    const docR914Id = 'DOC-R914-TARGET';
    await docRepo.putDocument(ctx, {
      id: docR914Id,
      tenantId: ctx.tenantId,
      templateId: 'TPL-R914',
      templateVersionId: 'TPLV-R914',
      templateVersionNumber: 1,
      title: 'R914 Confidential Doc',
      fileName: 'r914-confidential.docx',
      documentType: 'letter',
      templateName: 'TPL-R914',
      outputFormat: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 16,
      fileSha256: 'hash-r914',
      storageProvider: 'local-fs',
      storageKey: 'docs/r914-confidential.docx',
      primaryMatterId: 'M-R914-ORG-MATTER',
      generatedByUserId: 'P-000003',
      generatedAt: '2026-11-15T10:00:00.000Z',
      isDeleted: false,
    });

    const sourceOrgId = 'ORG-R914-SOURCE';
    await partyRepo.putOrganisation(
      ctx,
      makeClientOrganisation(sourceOrgId, 'R914 Source Client Ltd'),
    );
    const seedTemplate = cloneSeedMatterTemplate();
    const seedMatterFieldValues = structuredClone(
      createSeedStore().matters[0]!.fieldValues,
    );
    const reviewMatterRes = await runAsActionActor(
      'P-000003',
      () =>
        saveMatterRecord(
          {
            ...seedTemplate,
            fieldValues: seedMatterFieldValues,
            title: 'R914 Conflict Review Matter',
            clientId: sourceOrgId,
            engagementLetterStatus: 'Drafting',
            responsiblePartnerId: 'P-000003',
            supervisingPartnerId: 'P-000003',
            leadFeeEarnerId: 'P-000003',
            teamMemberIds: ['P-000003'],
            feeEstimateGbp: 5000,
            parties: [
              {
                id: 'pty-r914-1',
                name: 'R914 Source Client Ltd',
                role: 'Client',
                entityType: 'organisation',
                linkedRecordId: sourceOrgId,
              },
            ],
          },
          { byId: 'P-000003', saveMode: 'draft' },
        ),
      { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
    );
    expect(reviewMatterRes.errors).toBeUndefined();
    expect(reviewMatterRes.matter).toBeTruthy();
    const reviewMatterId = reviewMatterRes.matter!.id;

    // 1. Create initial conflict-decision barrier on source matter
    const conflictMatchId = 'MCH-R914-RESYNC';
    const buildConflictInput = (
      allowIds: string[],
      note: string,
    ): ConflictCheckRecordInput => ({
      status: 'Cleared',
      outcomeLabel: 'Approved with conditions',
      declarationConfirmed: true,
      reviewerMessage: note,
      lastRunAtDisplay: null,
      lastRunById: 'P-000003',
      lastRunByName: 'Bethan Rees',
      parties: [
        {
          id: 'pty-r914-1',
          name: 'R914 Source Client Ltd',
          role: 'Client',
          entityType: 'organisation',
          linkedRecordId: sourceOrgId,
        },
      ],
      matches: [
        {
          id: conflictMatchId,
          partyId: 'pty-r914-1',
          partyName: 'R914 Source Client Ltd',
          matchedRecordId: 'M-R914-ORG-MATTER',
          matchedRecordName: 'R914 Protected Client Matter',
          matchedRecordType: 'matter',
          strength: 'Exact',
          whereFound: 'matter clients',
          matterId: 'M-R914-ORG-MATTER',
          matterNumber: 'R914-ORG-1',
          responsiblePartnerId: 'P-000003',
          responsiblePartnerName: 'Bethan Rees',
          dateLabel: '01/11/2026',
          disposition: 'potential_conflict',
          note: 'Initial conflict wall',
          reviewerDecision: 'approve_with_conditions',
          reviewerConditionType: 'information_barrier',
          reviewerNote: note,
          barrierName: 'R914 Conflict Wall',
          barrierApprovedByPersonId: 'P-000038',
          barrierAllowPersonIds: allowIds,
          barrierTargets: [{ targetType: 'matter', targetId: reviewMatterId }],
        },
      ],
      runs: [],
      comments: [],
    });

    const initialConflictSave = await runAsActionActor(
      'P-000003',
      () =>
        updateMatterConflictRecord(
          reviewMatterId,
          buildConflictInput(['P-000003', 'P-000005'], 'Initial conflict wall'),
          'P-000003',
        ),
      { roles: ['risk_compliance', 'partner', 'barrier_manage'], mfaVerified: true },
    );
    expect(initialConflictSave.errors).toBeUndefined();

    const createdBarrier = (await barrierRepo.listBarriers(ctx)).find(
      (b) =>
        b.sourceKind === 'conflict_decision' &&
        b.sourceMatterId === reviewMatterId &&
        b.sourceConflictMatchId === conflictMatchId,
    )!;
    expect(createdBarrier).toBeDefined();
    const initialSourceTarget = createdBarrier.targets.find(
      (t) => t.targetType === 'matter' && t.targetId === reviewMatterId,
    )!;

    await new Promise((resolve) => setTimeout(resolve, 25));

    // 2. On `/barriers`, add organisation O, document D, allow P-000049, and explicit deny P-000002
    const barriersPageEdit = await runAsActionActor(
      'P-000003',
      () =>
        updateInformationBarrierAction({
          barrierId: createdBarrier.id,
          expectedRowVersion: createdBarrier.rowVersion,
          name: createdBarrier.name,
          reason: createdBarrier.reason,
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'matter', targetId: reviewMatterId },
            { targetType: 'organisation', targetId: protectedOrgId },
            { targetType: 'document', targetId: docR914Id },
          ],
          principals: [
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000005', effect: 'allow' },
            { personId: 'P-000049', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        }),
      { roles: ['risk_compliance', 'partner', 'barrier_manage'], mfaVerified: true },
    );
    expect((barriersPageEdit as { ok: boolean }).ok).toBe(true);

    const afterBarriersEdit = (await barrierRepo.getBarrierById(ctx, createdBarrier.id))!;
    const sourceTargetAfterEdit = afterBarriersEdit.targets.find(
      (t) => t.targetType === 'matter' && t.targetId === reviewMatterId,
    )!;
    const orgTargetAfterEdit = afterBarriersEdit.targets.find(
      (t) => t.targetType === 'organisation' && t.targetId === protectedOrgId,
    )!;
    const docTargetAfterEdit = afterBarriersEdit.targets.find(
      (t) => t.targetType === 'document' && t.targetId === docR914Id,
    )!;
    // Diff-based upsert kept the unchanged source matter target's original added_at & added_by_person_id,
    // while giving newly added targets a fresh timestamp
    expect(sourceTargetAfterEdit.addedAt).toBe(initialSourceTarget.addedAt);
    expect(sourceTargetAfterEdit.addedByPersonId).toBe(initialSourceTarget.addedByPersonId);
    expect(orgTargetAfterEdit.addedAt).not.toBe(initialSourceTarget.addedAt);

    await new Promise((resolve) => setTimeout(resolve, 25));

    // 3. Edit the conflict match allow-list in conflict review (replacing P-000005 with P-000038; no org/doc/deny in payload)
    const conflictResync = await runAsActionActor(
      'P-000003',
      () =>
        updateMatterConflictRecord(
          reviewMatterId,
          buildConflictInput(['P-000003', 'P-000038'], 'Updated conflict allow-list'),
          'P-000003',
        ),
      { roles: ['risk_compliance', 'partner', 'barrier_manage'], mfaVerified: true },
    );
    expect(conflictResync.errors).toBeUndefined();

    const afterResync = (await barrierRepo.getBarrierById(ctx, createdBarrier.id))!;
    // Client & document targets from `/barriers` are preserved with exact original addedAt & addedByPersonId
    const resyncSourceTarget = afterResync.targets.find(
      (t) => t.targetType === 'matter' && t.targetId === reviewMatterId,
    );
    const resyncOrgTarget = afterResync.targets.find(
      (t) => t.targetType === 'organisation' && t.targetId === protectedOrgId,
    );
    const resyncDocTarget = afterResync.targets.find(
      (t) => t.targetType === 'document' && t.targetId === docR914Id,
    );
    expect(resyncSourceTarget?.addedAt).toBe(initialSourceTarget.addedAt);
    expect(resyncSourceTarget?.addedByPersonId).toBe(initialSourceTarget.addedByPersonId);
    expect(resyncOrgTarget?.addedAt).toBe(orgTargetAfterEdit.addedAt);
    expect(resyncOrgTarget?.addedByPersonId).toBe(orgTargetAfterEdit.addedByPersonId);
    expect(resyncDocTarget?.addedAt).toBe(docTargetAfterEdit.addedAt);
    expect(resyncDocTarget?.addedByPersonId).toBe(docTargetAfterEdit.addedByPersonId);

    // Explicit deny & `/barriers` allow-list principal preserved alongside updated conflict allow-list
    expect(
      afterResync.principals.some((p) => p.personId === 'P-000002' && p.effect === 'deny'),
    ).toBe(true);
    expect(
      afterResync.principals.some((p) => p.personId === 'P-000049' && p.effect === 'allow'),
    ).toBe(true);
    expect(
      afterResync.principals.some((p) => p.personId === 'P-000038' && p.effect === 'allow'),
    ).toBe(true);
    expect(
      afterResync.principals.some((p) => p.personId === 'P-000003' && p.effect === 'allow'),
    ).toBe(true);
    expect(
      afterResync.principals.some((p) => p.personId === 'P-000005'),
    ).toBe(false);

    // Protected org's matters, enquiries, quotes, and document stay hidden from P-000002 (and unlisted P-000006)
    for (const blockedId of ['P-000002', 'P-000006']) {
      expect(await matterRepo.getMatterById(ctx, 'M-R914-ORG-MATTER', { viewerId: blockedId })).toBeNull();
      expect(await iqRepo.getEnquiryById(ctx, orgEnqId, { viewerId: blockedId })).toBeNull();
      expect(await iqRepo.getQuoteById(ctx, orgQuoteId, { viewerId: blockedId })).toBeNull();
      expect(await docRepo.getDocumentById(ctx, docR914Id, { viewerId: blockedId })).toBeNull();
    }
    expect(await matterRepo.getMatterById(ctx, 'M-R914-ORG-MATTER', { viewerId: 'P-000049' })).not.toBeNull();
    // Suggestion 1: Allow-listed P-000049 retains access to enquiry, quote, and document too
    expect(await iqRepo.getEnquiryById(ctx, orgEnqId, { viewerId: 'P-000049' })).not.toBeNull();
    expect(await iqRepo.getQuoteById(ctx, orgQuoteId, { viewerId: 'P-000049' })).not.toBeNull();
    expect(await docRepo.getDocumentById(ctx, docR914Id, { viewerId: 'P-000049' })).not.toBeNull();
  });

  it('uncovered_target_key_fails_closed', () => {
    const tenantCfg = getActiveTenantConfiguration();
    const tenantId = tenantCfg.tenantId;
    const actorUserId = 'P-R915-FE';
    const docActor = {
      id: actorUserId,
      tenantId,
      roles: ['fee_earner', 'partner'],
    };
    const matterActorInput = {
      context: {
        tenantId,
        correlationId: 'r915-unit-test',
        actorId: actorUserId,
        actorRoles: ['fee_earner', 'partner'],
        actorGroups: [],
        mfaVerified: false,
      },
      actor: {
        userId: actorUserId,
        roles: ['fee_earner', 'partner'],
      },
      config: {
        ...tenantCfg,
        environment: 'test' as const,
      },
    };
    const matter = {
      id: 'M-R915-1',
      clientId: 'O-R915-PRIMARY',
      additionalClientIds: ['P-R915-ADDITIONAL'],
      isStaffMatter: false,
      hasEthicalWall: false,
      restrictedAccessUserIds: [],
      responsiblePartnerId: actorUserId,
      supervisingPartnerId: actorUserId,
      leadFeeEarnerId: actorUserId,
      teamMemberIds: [],
    };
    const doc = {
      id: 'DOC-R915-1',
      tenantId,
      templateId: 'TPL-1',
      templateCode: 'TPL-1',
      templateVersionId: 'TPLV-1',
      templateVersionNumber: 1,
      title: 'R915 Test Doc',
      fileName: 'r915.docx',
      documentTypeKey: 'general_correspondence',
      sourceEntityType: 'matter' as const,
      sourceEntityId: 'M-R915-1',
      primaryMatterId: 'M-R915-1',
      primaryClientId: 'O-R915-PRIMARY',
      recipientPartyId: 'P-R915-RECIP',
      generatedByUserId: actorUserId,
      generatedAt: '2026-11-20T10:00:00.000Z',
      deletedAt: null,
      deletedByUserId: null,
      deleteReason: null,
      isDeleted: false,
    };
    const makeCtxWithKeys = (coveredTargetKeys: string[]) =>
      createViewerBarrierContextInternal({
        tenantId,
        viewerId: actorUserId,
        coveredTargetKeys,
      });

    // canPersonAccessBarrierTarget fails closed when person, organisation, or document key is omitted
    const partialCtx = makeCtxWithKeys([toBarrierTargetKey('matter', 'M-OTHER')]);
    expect(canPersonAccessBarrierTarget('person', 'P-R915-UNCOVERED', actorUserId, partialCtx)).toBe(false);
    expect(canPersonAccessBarrierTarget('organisation', 'O-R915-UNCOVERED', actorUserId, partialCtx)).toBe(false);
    expect(canPersonAccessBarrierTarget('document', 'DOC-R915-UNCOVERED', actorUserId, partialCtx)).toBe(false);
    expect(canPersonAccessBarrierTarget('matter', 'M-OTHER', actorUserId, partialCtx)).toBe(true);

    // canAccessMatter fails closed when primary client or additional client key is omitted from coveredTargetKeys
    expect(
      canAccessMatter(
        matterActorInput,
        matter,
        makeCtxWithKeys([toBarrierTargetKey('matter', matter.id)]),
      ),
    ).toBe(false);
    expect(
      canAccessMatter(
        matterActorInput,
        matter,
        makeCtxWithKeys([
          toBarrierTargetKey('matter', matter.id),
          toBarrierTargetKey('person', matter.clientId),
          toBarrierTargetKey('organisation', matter.clientId),
        ]),
      ),
    ).toBe(false);
    expect(
      canAccessMatter(
        matterActorInput,
        matter,
        makeCtxWithKeys([
          toBarrierTargetKey('matter', matter.id),
          toBarrierTargetKey('person', matter.clientId),
          toBarrierTargetKey('organisation', matter.clientId),
          toBarrierTargetKey('person', matter.additionalClientIds[0]!),
          toBarrierTargetKey('organisation', matter.additionalClientIds[0]!),
        ]),
      ),
    ).toBe(true);

    // canActorAccessGeneratedDocument fails closed when document.id, primaryClientId, recipientPartyId, or linkedClients lack coverage
    const matterKeys = [
      toBarrierTargetKey('matter', matter.id),
      toBarrierTargetKey('person', matter.clientId),
      toBarrierTargetKey('organisation', matter.clientId),
      toBarrierTargetKey('person', matter.additionalClientIds[0]!),
      toBarrierTargetKey('organisation', matter.additionalClientIds[0]!),
    ];
    expect(
      canActorAccessGeneratedDocument(
        docActor,
        doc,
        [matter],
        tenantCfg,
        makeCtxWithKeys(matterKeys),
      ),
    ).toBe(false);
    expect(
      canActorAccessGeneratedDocument(
        docActor,
        doc,
        [matter],
        tenantCfg,
        makeCtxWithKeys([...matterKeys, toBarrierTargetKey('document', doc.id)]),
      ),
    ).toBe(false);
    expect(
      canActorAccessGeneratedDocument(
        docActor,
        doc,
        [matter],
        tenantCfg,
        makeCtxWithKeys([
          ...matterKeys,
          toBarrierTargetKey('document', doc.id),
          toBarrierTargetKey('person', doc.recipientPartyId),
          toBarrierTargetKey('organisation', doc.recipientPartyId),
        ]),
        {
          linkedClients: [{ entityType: 'organisation', entityId: 'O-R915-EXTRA-LINK' }],
        },
      ),
    ).toBe(false);
    expect(
      canActorAccessGeneratedDocument(
        docActor,
        doc,
        [matter],
        tenantCfg,
        makeCtxWithKeys([
          ...matterKeys,
          toBarrierTargetKey('document', doc.id),
          toBarrierTargetKey('person', doc.recipientPartyId),
          toBarrierTargetKey('organisation', doc.recipientPartyId),
          toBarrierTargetKey('organisation', 'O-R915-EXTRA-LINK'),
        ]),
        {
          linkedClients: [{ entityType: 'organisation', entityId: 'O-R915-EXTRA-LINK' }],
        },
      ),
    ).toBe(true);
  });

  it('enquiry_linked_to_barriered_client_refused_on_save_before_conversion', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    let secretOrgId = '';
    let secretPersonId = '';
    let orgEnqId = '';
    let personEnqId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const orgRes = await saveOrganisationAction(
          { legalName: 'R915 Shielded Enquiry Client Ltd' },
          {},
        );
        secretOrgId = (orgRes as { organisation: Organisation }).organisation.id;

        const personRes = await savePersonAction(
          { firstName: 'R915', surname: 'ShieldedEnquirer' },
          {},
        );
        secretPersonId = (personRes as { person: Person }).person.id;

        const orgBarrier = await createInformationBarrierAction({
          name: 'R915 Org Enquiry Barrier',
          reason: 'Restrict unconverted org enquiry',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: secretOrgId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((orgBarrier as { ok: boolean }).ok).toBe(true);

        const personBarrier = await createInformationBarrierAction({
          name: 'R915 Person Enquiry Barrier',
          reason: 'Restrict unconverted person enquiry',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: secretPersonId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((personBarrier as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await runAsTestActor('P-000003', async () => {
      const savedOrgEnq = await saveEnquiryRecord(
        {
          channelId: 'enquiry_channel.phone',
          firstName: 'Clara',
          lastName: 'OrgContact',
          callingOnBehalfOf: 'R915 Shielded Enquiry Client Ltd',
          linkedOrganisationId: secretOrgId,
          email: 'clara@r915-org.invalid',
          phone: '07700900111',
          practiceAreaId: 'work_type.employment_and_hr',
          summary: 'Unconverted barriered org enquiry',
          notes: 'Detailed confidential enquiry intake notes for org.',
          urgencyId: 'enquiry_urgency.standard',
          privacyNoticeGiven: true,
        },
        { byId: 'P-000003' },
      );
      expect(isActionDenied(savedOrgEnq)).toBe(false);
      orgEnqId = savedOrgEnq.enquiry!.id;

      const savedPersonEnq = await saveEnquiryRecord(
        {
          channelId: 'enquiry_channel.phone',
          firstName: 'R915',
          lastName: 'ShieldedEnquirer',
          linkedPersonId: secretPersonId,
          email: 'person@r915-enq.invalid',
          phone: '07700900222',
          practiceAreaId: 'work_type.employment_and_hr',
          summary: 'Unconverted barriered person enquiry',
          notes: 'Detailed confidential enquiry intake notes for person.',
          urgencyId: 'enquiry_urgency.standard',
          privacyNoticeGiven: true,
        },
        { byId: 'P-000003' },
      );
      expect(isActionDenied(savedPersonEnq)).toBe(false);
      personEnqId = savedPersonEnq.enquiry!.id;
    });

    // Blocked partner P-000001 cannot edit either unconverted enquiry OR link a new enquiry to either client
    await runAsTestActor('P-000001', async () => {
      const editOrgRes = await saveEnquiryRecord(
        { summary: 'Unauthorised overwrite' },
        { id: orgEnqId, byId: 'P-000001' },
      );
      expect(isActionDenied(editOrgRes)).toBe(true);

      const editPersonRes = await saveEnquiryRecord(
        { summary: 'Unauthorised overwrite' },
        { id: personEnqId, byId: 'P-000001' },
      );
      expect(isActionDenied(editPersonRes)).toBe(true);

      const newLinkOrgRes = await saveEnquiryRecord(
        {
          channelId: 'enquiry_channel.phone',
          firstName: 'Blocked',
          lastName: 'Create',
          linkedOrganisationId: secretOrgId,
          email: 'blocked@r915.invalid',
          practiceAreaId: 'work_type.employment_and_hr',
          summary: 'Attempt linking barriered org',
          notes: 'Attempted create linking barriered org.',
          privacyNoticeGiven: true,
        },
        { byId: 'P-000001' },
      );
      expect(isActionDenied(newLinkOrgRes)).toBe(true);
    });

    // Allow-listed P-000003 can continue editing the unconverted enquiries
    await runAsTestActor('P-000003', async () => {
      const okEdit = await saveEnquiryRecord(
        { summary: 'Permitted allow-list edit before conversion' },
        { id: orgEnqId, byId: 'P-000003' },
      );
      expect(isActionDenied(okEdit)).toBe(false);
      expect(okEdit.enquiry?.summary).toBe('Permitted allow-list edit before conversion');
    });
  });

  it('quote_with_barriered_client_refused_on_edit_and_convert', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    let secretOrgId = '';
    let quoteId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const orgRes = await saveOrganisationAction(
          { legalName: 'R915 Shielded Quote Org Ltd' },
          {},
        );
        secretOrgId = (orgRes as { organisation: Organisation }).organisation.id;

        const barrierRes = await createInformationBarrierAction({
          name: 'R915 Quote Client Barrier',
          reason: 'Restrict quote linked to shielded org',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: secretOrgId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((barrierRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await runAsTestActor('P-000003', async () => {
      const savedQuote = await saveQuoteRecord(
        {
          clientType: 'existing',
          linkedOrganisationId: secretOrgId,
          practiceAreaId: 'work_type.employment_and_hr',
          scope: 'Confidential advisory scope',
          feeBasis: 'Fixed fee',
          feeAmountExVat: 2500,
          disbursements: [],
        },
        { byId: 'P-000003' },
      );
      expect(isActionDenied(savedQuote)).toBe(false);
      quoteId = savedQuote.quote!.id;
    });

    // Blocked partner P-000001 cannot edit, create-linked, log follow-up, or prepare conversion on the quote
    await runAsTestActor('P-000001', async () => {
      const editQuoteRes = await saveQuoteRecord(
        {
          clientType: 'existing',
          linkedOrganisationId: secretOrgId,
          practiceAreaId: 'work_type.employment_and_hr',
          scope: 'Unauthorised scope change',
          feeBasis: 'Fixed fee',
          feeAmountExVat: 3000,
          disbursements: [],
        },
        { id: quoteId, byId: 'P-000001' },
      );
      expect(isActionDenied(editQuoteRes)).toBe(true);

      const newLinkQuoteRes = await saveQuoteRecord(
        {
          clientType: 'existing',
          linkedOrganisationId: secretOrgId,
          practiceAreaId: 'work_type.employment_and_hr',
          scope: 'Unauthorised new quote for barriered client',
          feeBasis: 'Fixed fee',
          feeAmountExVat: 1200,
          disbursements: [],
        },
        { byId: 'P-000001' },
      );
      expect(isActionDenied(newLinkQuoteRes)).toBe(true);

      const followUpRes = await logQuoteFollowUpRecord(
        quoteId,
        { method: 'Phone', note: 'Unauthorised follow-up', nextFollowUpDate: null },
        'P-000001',
      );
      expect(isActionDenied(followUpRes)).toBe(true);

      const convertRes = await prepareQuoteConversionRecord(quoteId, 'P-000001');
      expect(convertRes.ok).toBe(false);
    });

    // Allow-listed P-000003 succeeds across edit, follow-up, and prepareQuoteConversionRecord
    await runAsTestActor('P-000003', async () => {
      const okEdit = await saveQuoteRecord(
        {
          clientType: 'existing',
          linkedOrganisationId: secretOrgId,
          practiceAreaId: 'work_type.employment_and_hr',
          scope: 'Updated confidential advisory scope',
          feeBasis: 'Fixed fee',
          feeAmountExVat: 2800,
          disbursements: [],
        },
        { id: quoteId, byId: 'P-000003' },
      );
      expect(isActionDenied(okEdit)).toBe(false);

      const okFollowUp = await logQuoteFollowUpRecord(
        quoteId,
        { method: 'Phone', note: 'Allow-listed follow-up', nextFollowUpDate: null },
        'P-000003',
      );
      expect(isActionDenied(okFollowUp)).toBe(false);

      const okConvert = await prepareQuoteConversionRecord(quoteId, 'P-000003');
      expect(okConvert.ok).toBe(true);
      expect(okConvert.quoteId).toBe(quoteId);
    });
  });

  it('task_linked_to_barriered_client_or_document_refused_on_save_take_comment', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const docRepo = new TenantDocumentRepository();
    let secretPersonId = '';
    let secretMatterId = '';
    const clientCascadeDocId = 'DOC-R915-CLIENT-CASCADE';
    const matterLinkDocId = 'DOC-R915-MATTER-LINK-CASCADE';
    let clientTaskId = '';
    let clientDocTaskId = '';
    let matterDocTaskId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const personRes = await savePersonAction(
          { firstName: 'R915', surname: 'TaskShieldedPerson' },
          {},
        );
        secretPersonId = (personRes as { person: Person }).person.id;

        const orgRes = await saveOrganisationAction(
          { legalName: 'R915 Task Matter Org Ltd' },
          {},
        );
        const secretOrgId = (orgRes as { organisation: Organisation }).organisation.id;

        const mRes = await saveMatterRecord(
          {
            title: 'R915 Barriered Task Matter',
            clientId: secretOrgId,
            matterStatusId: 'matter_status.prospective_enquiry',
            practiceAreaId: 'work_type.employment_and_hr',
            workTypeSubcategoryId: 'work_type.employment_and_hr_tribunal_claims',
            responsiblePartnerId: 'P-000003',
            leadFeeEarnerId: 'P-000003',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        secretMatterId = mRes.matter!.id;

        const pBarrier = await createInformationBarrierAction({
          name: 'R915 Task Client Barrier',
          reason: 'Restrict client and cascading doc tasks',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: secretPersonId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((pBarrier as { ok: boolean }).ok).toBe(true);

        const mBarrier = await createInformationBarrierAction({
          name: 'R915 Task Matter Barrier',
          reason: 'Restrict matter and doc-link cascading tasks',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: secretMatterId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((mBarrier as { ok: boolean }).ok).toBe(true);

        // Two docs with NO direct document barrier:
        // (1) cascades via primaryClientId -> barriered person
        await docRepo.putDocument(ctx3, {
          id: clientCascadeDocId,
          tenantId: ctx3.tenantId,
          templateId: 'TPL-R915',
          templateVersionId: 'TPLV-R915',
          templateVersionNumber: 1,
          title: 'Doc Cascading Via Client Only',
          fileName: 'client-cascade.docx',
          documentType: 'letter',
          templateName: 'TPL-R915',
          outputFormat: 'docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 64,
          fileSha256: 'hash-r915-c',
          storageProvider: 'local-fs',
          storageKey: 'docs/r915-client-cascade.docx',
          primaryClientId: secretPersonId,
          generatedByUserId: 'P-000003',
          generatedAt: '2026-11-20T10:00:00.000Z',
          isDeleted: false,
        });
        // (2) cascades via document_links -> barriered matter
        await docRepo.putDocument(ctx3, {
          id: matterLinkDocId,
          tenantId: ctx3.tenantId,
          templateId: 'TPL-R915',
          templateVersionId: 'TPLV-R915',
          templateVersionNumber: 1,
          title: 'Doc Cascading Via Document Link Only',
          fileName: 'matter-link-cascade.docx',
          documentType: 'letter',
          templateName: 'TPL-R915',
          outputFormat: 'docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 64,
          fileSha256: 'hash-r915-m',
          storageProvider: 'local-fs',
          storageKey: 'docs/r915-matter-link-cascade.docx',
          generatedByUserId: 'P-000003',
          generatedAt: '2026-11-20T10:05:00.000Z',
          isDeleted: false,
        });
        await docRepo.putDocumentLink(ctx3, {
          id: 'DLNK-R915-1',
          tenantId: ctx3.tenantId,
          documentId: matterLinkDocId,
          entityType: 'matter',
          entityId: secretMatterId,
          linkRole: 'source_matter',
          createdAt: '2026-11-20T10:05:00.000Z',
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // Allow-listed P-000003 creates all 3 team-queued tasks on shared team TM-000009 (where P-000001 is also a member)
    await runAsTestActor('P-000003', async () => {
      const t1 = await saveTaskRecord(
        {
          title: 'Review barriered client onboarding',
          dueAt: '2026-12-15',
          assignedTeamId: 'TM-000009',
          assignedPersonId: null,
          linkedRecords: [{ recordType: 'person', recordId: secretPersonId }],
        },
        'P-000003',
      );
      expect(isActionDenied(t1)).toBe(false);
      clientTaskId = t1.task!.id;

      const t2 = await saveTaskRecord(
        {
          title: 'Review client-cascading document',
          dueAt: '2026-12-15',
          assignedTeamId: 'TM-000009',
          assignedPersonId: null,
          linkedRecords: [{ recordType: 'document' as never, recordId: clientCascadeDocId }],
        },
        'P-000003',
      );
      expect(isActionDenied(t2)).toBe(false);
      clientDocTaskId = t2.task!.id;

      const t3 = await saveTaskRecord(
        {
          title: 'Review doc-link cascading document',
          dueAt: '2026-12-15',
          assignedTeamId: 'TM-000009',
          assignedPersonId: null,
          linkedRecords: [{ recordType: 'document' as never, recordId: matterLinkDocId }],
        },
        'P-000003',
      );
      expect(isActionDenied(t3)).toBe(false);
      matterDocTaskId = t3.task!.id;
    });

    const buildTaskEditPayload = (taskId: string) => ({
      id: taskId,
      title: 'R931 Barrier-Checked Task Update',
      dueAt: '2026-12-20',
      assignedTeamId: 'TM-000009',
    });
    const newClientLinkPayload = {
      title: 'New task linking barriered client',
      dueAt: '2026-12-15',
      assignedTeamId: 'TM-000009',
      assignedPersonId: null,
      linkedRecords: [{ recordType: 'person' as const, recordId: secretPersonId }],
    };
    const newDocLinkPayload = {
      title: 'New task linking cascading doc',
      dueAt: '2026-12-15',
      assignedTeamId: 'TM-000009',
      assignedPersonId: null,
      linkedRecords: [{ recordType: 'document' as never, recordId: clientCascadeDocId }],
    };

    // Blocked team member P-000001 cannot create-linked, edit, take, or comment on ANY of the 3 tasks
    await runAsTestActor('P-000001', async () => {
      for (const existingTaskId of [clientTaskId, clientDocTaskId, matterDocTaskId]) {
        const editRes = await saveTaskRecord(buildTaskEditPayload(existingTaskId), 'P-000001');
        expect(isActionDenied(editRes)).toBe(true);
        expect(editRes.code).toBe('FORBIDDEN');

        const takeRes = await takeTaskRecord(existingTaskId, 'P-000001');
        expect(isActionDenied(takeRes)).toBe(true);
        expect(takeRes.code).toBe('FORBIDDEN');

        const commentRes = await addTaskCommentRecord(
          existingTaskId,
          'Unauthorised comment attempt',
          'P-000001',
        );
        expect(isActionDenied(commentRes)).toBe(true);
        expect(commentRes.code).toBe('FORBIDDEN');
      }

      const newClientLinkTask = await saveTaskRecord(newClientLinkPayload, 'P-000001');
      expect(isActionDenied(newClientLinkTask)).toBe(true);
      expect(newClientLinkTask.code).toBe('FORBIDDEN');

      const newDocLinkTask = await saveTaskRecord(newDocLinkPayload, 'P-000001');
      expect(isActionDenied(newDocLinkTask)).toBe(true);
      expect(newDocLinkTask.code).toBe('FORBIDDEN');
    });

    // Allow-listed P-000003 succeeds with the IDENTICAL edit and new-task payloads (as well as take and comment)
    await runAsTestActor('P-000003', async () => {
      const allowedNewClientTask = await saveTaskRecord(newClientLinkPayload, 'P-000003');
      expect(isActionDenied(allowedNewClientTask)).toBe(false);
      expect(allowedNewClientTask.task?.id).toBeTruthy();

      const allowedNewDocTask = await saveTaskRecord(newDocLinkPayload, 'P-000003');
      expect(isActionDenied(allowedNewDocTask)).toBe(false);
      expect(allowedNewDocTask.task?.id).toBeTruthy();

      for (const existingTaskId of [clientTaskId, clientDocTaskId, matterDocTaskId]) {
        const editOk = await saveTaskRecord(buildTaskEditPayload(existingTaskId), 'P-000003');
        expect(isActionDenied(editOk)).toBe(false);
        expect(editOk.task?.title).toBe('R931 Barrier-Checked Task Update');

        const takeOk = await takeTaskRecord(existingTaskId, 'P-000003');
        expect(isActionDenied(takeOk)).toBe(false);

        const commentOk = await addTaskCommentRecord(
          existingTaskId,
          'Permitted allow-listed comment',
          'P-000003',
        );
        expect(isActionDenied(commentOk)).toBe(false);
        expect(commentOk.task?.comments.some((c) => c.text === 'Permitted allow-listed comment')).toBe(true);
      }
    });
  });

  it('unknown_outbox_template_without_recipient_fails_closed', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const outboxRepo = new TenantOutboxRepository();
    const ctx = testTenantCtx('P-000003');
    await outboxRepo.clearTenantData(ctx);

    const tenantConfig = loadAndValidateTenantConfig(
      notALawFirmConfig,
      {
        integrations: {
          pmsConnectionSecretVaultRef: 'kv://kv-notalawfirm-test/pms-connection-string',
          companiesHouseApiKeyVaultRef: 'kv://kv-notalawfirm-test/companies-house-api-key',
          aiProviderChoice: 'disabled',
          email: {
            provider: 'dev_catcher',
            senderAddress: 'noreply@notalawfirm.example',
            recipientAllowList: ['@notalawfirm.example', '@external-client.example'],
          },
        },
      },
      'test',
    ) as TenantConfiguration;

    const unknownTemplate = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'r916-unknown-template',
      templateKey: 'custom.unlisted_r916',
      recipients: { to: ['staff@notalawfirm.example'] },
      subject: 'Unlisted R916 Secret',
      htmlBody: '<p>Unlisted secret body</p>',
      textBody: 'Unlisted secret body',
      recipientPersonId: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });
    const internalPrefix = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'r916-internal-prefix',
      templateKey: 'internal_custom_r916',
      recipients: { to: ['staff@notalawfirm.example'] },
      subject: 'Internal Prefix R916 Secret',
      htmlBody: '<p>Internal prefix body</p>',
      textBody: 'Internal prefix body',
      recipientPersonId: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });
    const emptyTemplate = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'r916-empty-template',
      templateKey: 'custom.blank_to_clear_r916',
      recipients: { to: ['staff@notalawfirm.example'] },
      subject: 'Empty Template R916 Secret',
      htmlBody: '<p>Empty template body</p>',
      textBody: 'Empty template body',
      recipientPersonId: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });
    await outboxRepo.withTenantTransaction(ctx, (tx) =>
      tx.query(
        `UPDATE public.email_outbox SET template_key = '' WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, emptyTemplate.record.id],
      ),
    );
    const internalMissingRecipient = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'r916-internal-missing-recipient',
      templateKey: 'notification.task_due_soon',
      recipients: { to: ['staff@notalawfirm.example'] },
      subject: 'Internal Missing Recipient R916 Secret',
      htmlBody: '<p>Internal missing recipient</p>',
      textBody: 'Internal missing recipient',
      recipientPersonId: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });
    const clientFacingAllowed = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'r916-client-facing-allowed',
      templateKey: 'communication.chase.quote.step1',
      recipients: { to: ['client@external-client.example'] },
      subject: 'Your quote from Pembroke Vaughan',
      htmlBody: '<p>Client quote body</p>',
      textBody: 'Client quote body',
      recipientPersonId: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });

    const deliveredSubjects: string[] = [];
    const emailSender: EmailSender = {
      provider: 'dev_catcher',
      send: async (_c, msg) => {
        deliveredSubjects.push(msg.subject);
        return { status: 'sent', provider: 'dev_catcher', providerMessageId: 'r916-sent' };
      },
    };

    const drainRes = await drainEmailOutboxForTenant(ctx, {
      tenantConfig,
      outboxRepository: outboxRepo,
      emailSender,
      actorId: 'system:outbox-drain',
      now: new Date(Date.now() + 5_000),
    });

    expect(drainRes.sentCount).toBe(1);
    expect(drainRes.droppedBarrierCount).toBe(4);
    expect(deliveredSubjects).toEqual(['Your quote from Pembroke Vaughan']);

    for (const unknownId of [unknownTemplate.record.id, emptyTemplate.record.id]) {
      const row = await outboxRepo.getOutboxRecordById(ctx, unknownId);
      expect(row?.status).toBe('dropped_barrier');
      expect(row?.lastErrorCode).toBe('UNRECOGNISED_OUTBOX_TEMPLATE');
    }
    for (const missingRecipientId of [
      internalPrefix.record.id,
      internalMissingRecipient.record.id,
    ]) {
      const row = await outboxRepo.getOutboxRecordById(ctx, missingRecipientId);
      expect(row?.status).toBe('dropped_barrier');
      expect(row?.lastErrorCode).toBe('BARRIER_RECIPIENT_BLOCKED');
    }

    const unknownAuditEntries = await getAuditRepository().listAuditEntriesForRecord(
      ctx,
      'email_outbox',
      unknownTemplate.record.id,
    );
    expect(unknownAuditEntries.length).toBeGreaterThan(0);
    expect(unknownAuditEntries[0]?.reason).toContain('unrecognised');
    expect(unknownAuditEntries[0]?.reason).not.toContain(
      'blocked by an active information barrier',
    );

    const allowedRow = await outboxRepo.getOutboxRecordById(ctx, clientFacingAllowed.record.id);
    expect(allowedRow?.status).toBe('sent');
  });

  it('restricted_conflict_hit_not_reversible_and_one_per_party', () => {
    const store = createSeedStore();
    const tenantId = 'not-a-law-firm';
    const partyId = 'party-r917-1';
    const partyName = 'Aurelia Vane';

    const hiddenMatter1: Matter = {
      ...store.matters[0]!,
      id: 'M-R917-CLOSE',
      matterNumber: 'R917-001',
      title: 'Aurelia Vane Advisory Partial Match',
      isStaffMatter: true,
      restrictedAccessUserIds: ['P-000003'],
      parties: [
        {
          id: 'mp-r917-1',
          name: 'Aurelia Vane Holdings',
          role: 'Client',
          entityType: 'organisation',
          linkedRecordId: null,
        },
      ],
    };
    const hiddenMatter2: Matter = {
      ...store.matters[0]!,
      id: 'M-R917-EXACT',
      matterNumber: 'R917-002',
      title: 'Aurelia Vane Exact Match',
      isStaffMatter: true,
      restrictedAccessUserIds: ['P-000003'],
      parties: [
        {
          id: 'mp-r917-2',
          name: 'Aurelia Vane',
          role: 'Opponent',
          entityType: 'person',
          linkedRecordId: null,
        },
      ],
    };

    const hiddenPerson1: Person = {
      ...store.people[0]!,
      id: 'P-R917-CLOSE',
      isEmployee: false,
      firstName: 'Aurelia',
      surname: 'Vane-Smythe',
    };
    const hiddenPerson2: Person = {
      ...store.people[0]!,
      id: 'P-R917-EXACT',
      isEmployee: false,
      firstName: 'Aurelia',
      surname: 'Vane',
    };

    const hiddenEnquiry1: Enquiry = {
      ...store.enquiries[0]!,
      id: 'ENQ-R917-1',
      reference: 'ENQ-R917-1',
      receivedAt: '2026-11-10T10:00:00.000Z',
      channelId: 'enquiry_channel.phone',
      firstName: 'Aurelia',
      lastName: 'Vane-Jones',
      callingOnBehalfOf: '',
      linkedOrganisationId: null,
      email: 'a1@r917.invalid',
      phone: '',
      practiceAreaId: 'work_type.employment_and_hr',
      summary: 'Partial match hidden enquiry',
      notes: '',
      otherPartiesNamed: '',
      status: 'New',
      assignedToId: null,
      assignedTeamId: null,
      linkedPersonId: null,
      convertedMatterId: null,
      anonymisedAt: null,
      createdById: 'P-000003',
      createdAt: '2026-11-10T10:00:00.000Z',
      updatedById: 'P-000003',
      updatedAt: '2026-11-10T10:00:00.000Z',
    };
    const hiddenEnquiry2: Enquiry = {
      ...hiddenEnquiry1,
      id: 'ENQ-R917-2',
      reference: 'ENQ-R917-2',
      firstName: 'Aurelia',
      lastName: 'Vane',
      otherPartiesNamed: 'Aurelia Vane',
    };

    const runSearch = () =>
      searchMatterConflicts(
        {
          parties: [
            {
              id: partyId,
              name: partyName,
              entityType: 'person',
              role: 'Client',
              linkedRecordId: null,
            },
          ],
        },
        {
          matters: [hiddenMatter1, hiddenMatter2],
          people: [hiddenPerson1, hiddenPerson2],
          organisations: [],
          enquiries: [hiddenEnquiry1, hiddenEnquiry2],
          links: [],
          tenantId,
          canView: () => false,
          canViewEnquiry: () => false,
          canViewPerson: () => false,
          canViewOrganisation: () => false,
        },
      );

    const run1 = runSearch();
    const run2 = runSearch();

    // At most 1 restricted hit per category per party (1 matter, 1 client, 1 enquiry), escalated to Exact
    const restricted1 = run1.filter((m) => m.restricted);
    const restricted2 = run2.filter((m) => m.restricted);
    expect(restricted1).toHaveLength(3);
    expect(restricted2).toHaveLength(3);

    expect(restricted1.map((m) => m.matchedRecordName).sort()).toEqual([
      'Match on a restricted client',
      'Match on a restricted enquiry',
      'Match on a restricted matter',
    ]);
    for (const hit of restricted1) {
      expect(hit.strength).toBe('Exact');
      expect(hit.matchedRecordId).toBe('');
      expect(hit.id).toMatch(new RegExp(`^match-restricted(?:-(?:client|enq))?-${partyId}-[0-9a-f]{32}$`));
    }

    // Two consecutive runs produce non-correlated per-run CSPRNG tokens (never deterministic SHA-256)
    const idsRun1 = new Set(restricted1.map((m) => m.id));
    for (const hit2 of restricted2) {
      expect(idsRun1.has(hit2.id)).toBe(false);
    }
    const matterHit1 = restricted1.find((m) => m.matchedRecordName === 'Match on a restricted matter')!;
    const clientHit1 = restricted1.find((m) => m.matchedRecordName === 'Match on a restricted client')!;
    const enquiryHit1 = restricted1.find((m) => m.matchedRecordName === 'Match on a restricted enquiry')!;
    const legacyHash = (recordId: string) =>
      crypto
        .createHash('sha256')
        .update(`${tenantId}:${recordId}`)
        .digest('hex')
        .slice(0, 16);
    expect(matterHit1.id).not.toContain(legacyHash(`${partyId}:${hiddenMatter1.id}`));
    expect(matterHit1.id).not.toContain(legacyHash(`${partyId}:${hiddenMatter2.id}`));
    expect(clientHit1.id).not.toContain(legacyHash(`${partyId}:person:${hiddenPerson1.id}`));
    expect(clientHit1.id).not.toContain(legacyHash(`${partyId}:person:${hiddenPerson2.id}`));
    expect(enquiryHit1.id).not.toContain(legacyHash(`${partyId}:${hiddenEnquiry1.id}`));
    expect(enquiryHit1.id).not.toContain(legacyHash(`${partyId}:${hiddenEnquiry2.id}`));

    // Reconciling a persisted Risk-approved matter preserves approved IDs & decisions across fresh CSPRNG tokens
    const storedApproved = restricted1.map((m) => ({
      ...m,
      reviewerDecision: 'approve' as const,
      reviewerConditionType: null,
      reviewedById: 'P-000003',
      reviewedByName: 'Bethan Rees',
      reviewedAt: '2026-11-20T12:00:00.000Z',
    }));
    const approvedIds = storedApproved.map((m) => m.id);
    const reconciledOnResave = reconcileServerConflictMatches({
      serverMatches: run2,
      submittedMatches: run2,
      existingStoredMatches: storedApproved,
      canReviewConditions: false,
    });
    expect(reconciledOnResave.filter((m) => m.restricted)).toHaveLength(3);
    expect(hasUnapprovedRestrictedMatches(reconciledOnResave, approvedIds)).toBe(false);

    // Suggestion 3: Permitted viewer receives real unredacted hits without restriction placeholders
    const visibleHits = searchMatterConflicts(
      {
        parties: [
          {
            id: partyId,
            name: partyName,
            entityType: 'person',
            role: 'Client',
            linkedRecordId: null,
          },
        ],
      },
      {
        matters: [hiddenMatter1, hiddenMatter2],
        people: [hiddenPerson1, hiddenPerson2],
        organisations: [],
        enquiries: [hiddenEnquiry1, hiddenEnquiry2],
        links: [],
        tenantId,
        canView: () => true,
        canViewEnquiry: () => true,
        canViewPerson: () => true,
        canViewOrganisation: () => true,
      },
    );
    expect(visibleHits.every((h) => !h.restricted)).toBe(true);
    expect(visibleHits.some((h) => h.matchedRecordId === hiddenMatter2.id)).toBe(true);
    expect(visibleHits.some((h) => h.matchedRecordId === hiddenPerson2.id)).toBe(true);
    expect(visibleHits.some((h) => h.matchedRecordId === hiddenEnquiry2.id)).toBe(true);
  });

  it('conflict_search_does_not_expand_via_barriered_party_signals', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const partyRepo = getPartyRepository();
    const hrRepo = getHrAndRbacRepository();

    let barrieredOrgId = '';
    let visiblePrivateHolderId = '';
    let visibleLinkedAffiliateId = '';
    let indirectVisibleMatterId = '';
    let indirectLinkMatterId = '';
    const barrieredOrgName = 'Kestrel Quartz';
    const privateAliasName = 'Fjord Sphinx';
    const privateSharedEmail = 'private-signal-r918@secret-signal.example';
    const privateCompanyNo = '09918819';
    const affiliateFirstName = 'R918UnbarrieredAffiliate';
    const affiliateSurname = 'LinkedOnlyViaBarriered';

    await runAsActionActor(
      'P-000003',
      async () => {
        // Unbarriered person & matter matching ONLY the barriered org's private alias/email
        const holderRes = await savePersonAction(
          {
            firstName: 'SignalHolder',
            surname: 'R918UnrelatedName',
            emails: [
              {
                id: 'EM-R918-HOLDER',
                address: privateSharedEmail,
                typeId: 'email_type.work',
                isPrimary: true,
              },
            ],
          },
          {},
        );
        visiblePrivateHolderId = (holderRes as { person: Person }).person.id;

        const m1Res = await saveMatterRecord(
          {
            title: 'Visible Alias Target Matter R918',
            clientId: visiblePrivateHolderId,
            matterStatusId: 'matter_status.prospective_enquiry',
            practiceAreaId: 'work_type.employment_and_hr',
            workTypeSubcategoryId: 'work_type.employment_and_hr_tribunal_claims',
            responsiblePartnerId: 'P-000002',
            leadFeeEarnerId: 'P-000002',
            parties: [
              {
                id: 'mp-r918-alias',
                name: privateAliasName,
                role: 'Opponent',
                entityType: 'organisation',
                linkedRecordId: null,
              },
            ],
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        indirectVisibleMatterId = m1Res.matter!.id;

        // Unbarriered affiliate linked to the barriered org, plus an unbarriered matter for that affiliate
        const affiliateRes = await savePersonAction(
          { firstName: affiliateFirstName, surname: affiliateSurname },
          {},
        );
        visibleLinkedAffiliateId = (affiliateRes as { person: Person }).person.id;

        const m2Res = await saveMatterRecord(
          {
            title: 'Visible Affiliate Link Matter R918',
            clientId: visibleLinkedAffiliateId,
            matterStatusId: 'matter_status.prospective_enquiry',
            practiceAreaId: 'work_type.employment_and_hr',
            workTypeSubcategoryId: 'work_type.employment_and_hr_tribunal_claims',
            responsiblePartnerId: 'P-000002',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        indirectLinkMatterId = m2Res.matter!.id;

        // Create the barriered org with private alias/email/companyNumber + link to unbarriered affiliate
        const orgRes = await saveOrganisationAction(
          {
            legalName: barrieredOrgName,
            otherNames: [{ id: 'ON-R918-1', name: privateAliasName, typeId: 'other_name_type.trading_as' }],
            generalEmail: privateSharedEmail,
            companyNumber: privateCompanyNo,
          },
          {},
        );
        barrieredOrgId = (orgRes as { organisation: Organisation }).organisation.id;

        await partyRepo.putLink(ctx3, {
          id: 'LNK-R918-1',
          personId: visibleLinkedAffiliateId,
          organisationId: barrieredOrgId,
          jobTitle: 'Director',
          department: '',
          roleWithinOrganisation: 'Director',
          contactRoleIds: [],
          isPrimaryContact: false,
          isCurrent: true,
          startDate: null,
          endDate: null,
          contactStatusId: null,
          createdById: 'P-000003',
          createdAt: '2026-11-20T10:00:00.000Z',
          updatedById: 'P-000003',
          updatedAt: '2026-11-20T10:00:00.000Z',
        });

        const barrierRes = await createInformationBarrierAction({
          name: 'R918 Barriered Org Signal Shield',
          reason: 'Block private signals and links from conflict expansion',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: barrieredOrgId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((barrierRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const [staffPeople, teams, rbacCfg] = await Promise.all([
      partyRepo.listAllPeople<Person>(ctx3, { employeesAndLeaversOnly: true }),
      hrRepo.listAllTeams(ctx3),
      loadEffectiveTenantRbacConfig(ctx3),
    ]);

    const searchParties: ConflictCheckParty[] = [
      {
        id: 'cp-r918-query',
        name: barrieredOrgName,
        entityType: 'organisation',
        role: 'Client',
        linkedRecordId: null,
      },
    ];
    const querySignals = extractConflictSignalsFromParties(searchParties);

    // Blocked viewer P-000002 gets 1 redacted hit on the barriered org itself,
    // NEVER expanding via private alias/email/companyNo or linked unbarriered affiliate
    const ctxBlocked = testTenantCtx('P-000002');
    const blockedGraph = await loadScopedConflictSearchGraphForParity(
      ctxBlocked,
      querySignals,
      'P-000002',
      staffPeople,
      teams as never,
      rbacCfg,
    );
    const blockedMatches = searchMatterConflicts(
      { parties: searchParties },
      {
        matters: blockedGraph.matters,
        enquiries: blockedGraph.enquiries,
        people: blockedGraph.people,
        organisations: blockedGraph.organisations,
        links: blockedGraph.links,
        tenantId: ctxBlocked.tenantId,
        canView: blockedGraph.canViewMatter,
        canViewEnquiry: blockedGraph.canViewEnquiry,
        canViewPerson: blockedGraph.canViewPerson,
        canViewOrganisation: blockedGraph.canViewOrganisation,
      },
    );
    expect(blockedMatches).toHaveLength(1);
    expect(blockedMatches[0]?.restricted).toBe(true);
    expect(blockedMatches[0]?.matchedRecordName).toBe('Match on a restricted client');
    const blockedMatchesSerialized = JSON.stringify(blockedMatches);
    expect(blockedMatchesSerialized).not.toContain(privateAliasName);
    expect(blockedMatchesSerialized).not.toContain(privateSharedEmail);
    expect(blockedMatchesSerialized).not.toContain(visiblePrivateHolderId);
    expect(blockedMatchesSerialized).not.toContain(visibleLinkedAffiliateId);
    expect(blockedMatchesSerialized).not.toContain(indirectVisibleMatterId);
    expect(blockedMatchesSerialized).not.toContain(indirectLinkMatterId);
    expect(blockedGraph.matters.some((m) => m.id === indirectVisibleMatterId || m.id === indirectLinkMatterId)).toBe(false);
    expect(blockedGraph.links.some((l) => l.id === 'LNK-R918-1')).toBe(false);
    expect(blockedGraph.people.some((p) => p.id === visiblePrivateHolderId || p.id === visibleLinkedAffiliateId)).toBe(false);

    // Searching by linkedRecordId on the barriered org must likewise yield only 1 redacted hit without signal harvesting
    const linkedQueryParties: ConflictCheckParty[] = [
      {
        id: 'cp-r918-linked-id',
        name: 'Velvet Canopy',
        entityType: 'organisation',
        role: 'Client',
        linkedRecordId: barrieredOrgId,
      },
    ];
    const linkedBlockedGraph = await loadScopedConflictSearchGraphForParity(
      ctxBlocked,
      extractConflictSignalsFromParties(linkedQueryParties),
      'P-000002',
      staffPeople,
      teams as never,
      rbacCfg,
    );
    expect(
      linkedBlockedGraph.matters
        .filter((m) => m.id === indirectVisibleMatterId || m.id === indirectLinkMatterId)
        .map((m) => ({ id: m.id, title: m.title, clientId: m.clientId })),
    ).toEqual([]);
    expect(
      linkedBlockedGraph.people
        .filter((p) => p.id === visiblePrivateHolderId || p.id === visibleLinkedAffiliateId)
        .map((p) => p.id),
    ).toEqual([]);
    const linkedBlockedMatches = searchMatterConflicts(
      { parties: linkedQueryParties },
      {
        matters: linkedBlockedGraph.matters,
        enquiries: linkedBlockedGraph.enquiries,
        people: [...linkedBlockedGraph.people],
        organisations: [...linkedBlockedGraph.organisations],
        links: linkedBlockedGraph.links,
        tenantId: ctxBlocked.tenantId,
        canView: linkedBlockedGraph.canViewMatter,
        canViewEnquiry: linkedBlockedGraph.canViewEnquiry,
        canViewPerson: linkedBlockedGraph.canViewPerson,
        canViewOrganisation: linkedBlockedGraph.canViewOrganisation,
      },
    );
    expect(linkedBlockedMatches).toHaveLength(1);
    expect(linkedBlockedMatches[0]?.restricted).toBe(true);
    expect(linkedBlockedMatches.some((m) => m.matterId === indirectVisibleMatterId || m.matterId === indirectLinkMatterId)).toBe(false);

    // Allow-listed viewer P-000003 DOES harvest signals and sees the org, affiliate link, and alias matter
    const allowedGraph = await loadScopedConflictSearchGraphForParity(
      ctx3,
      extractConflictSignalsFromParties(linkedQueryParties),
      'P-000003',
      staffPeople,
      teams as never,
      rbacCfg,
    );
    const allowedMatches = searchMatterConflicts(
      { parties: linkedQueryParties },
      {
        matters: allowedGraph.matters,
        enquiries: allowedGraph.enquiries,
        people: allowedGraph.people,
        organisations: allowedGraph.organisations,
        links: allowedGraph.links,
        tenantId: ctx3.tenantId,
        canView: allowedGraph.canViewMatter,
        canViewEnquiry: allowedGraph.canViewEnquiry,
        canViewPerson: allowedGraph.canViewPerson,
        canViewOrganisation: allowedGraph.canViewOrganisation,
      },
    );
    expect(allowedGraph.matters.some((m) => m.id === indirectVisibleMatterId)).toBe(true);
    expect(allowedGraph.matters.some((m) => m.id === indirectLinkMatterId)).toBe(true);
    expect(allowedMatches.some((m) => m.matchedRecordId === barrieredOrgId)).toBe(true);
    expect(allowedMatches.some((m) => m.matterId === indirectVisibleMatterId)).toBe(true);
    expect(allowedMatches.some((m) => m.matchedRecordId === visibleLinkedAffiliateId)).toBe(true);

    // R928: Exercise the production runMatterConflictSearchRecord path (loadFullConflictSearchGraph)
    // for both blocked (P-000002) and allow-listed (P-000003) viewers on identical inputs.
    await runAsActionActor(
      'P-000002',
      async () => {
        const prodBlockedByName = await runMatterConflictSearchRecord(
          { parties: searchParties },
          'P-000002',
        );
        expect(prodBlockedByName.errors).toBeUndefined();
        expect(prodBlockedByName.matches).toHaveLength(1);
        expect(prodBlockedByName.matches[0]?.restricted).toBe(true);
        expect(prodBlockedByName.matches[0]?.matchedRecordName).toBe(
          'Match on a restricted client',
        );
        const serializedNameRes = JSON.stringify(prodBlockedByName.matches);
        expect(serializedNameRes).not.toContain(privateAliasName);
        expect(serializedNameRes).not.toContain(privateSharedEmail);
        expect(serializedNameRes).not.toContain(privateCompanyNo);
        expect(serializedNameRes).not.toContain(visiblePrivateHolderId);
        expect(serializedNameRes).not.toContain(visibleLinkedAffiliateId);
        expect(serializedNameRes).not.toContain(indirectVisibleMatterId);
        expect(serializedNameRes).not.toContain(indirectLinkMatterId);

        const prodBlockedById = await runMatterConflictSearchRecord(
          { parties: linkedQueryParties },
          'P-000002',
        );
        expect(prodBlockedById.errors).toBeUndefined();
        expect(prodBlockedById.matches).toHaveLength(1);
        expect(prodBlockedById.matches[0]?.restricted).toBe(true);
        expect(
          prodBlockedById.matches.some(
            (m) =>
              m.matterId === indirectVisibleMatterId ||
              m.matterId === indirectLinkMatterId ||
              m.matchedRecordId === visiblePrivateHolderId ||
              m.matchedRecordId === visibleLinkedAffiliateId,
          ),
        ).toBe(false);
      },
      { roles: ['partner', 'fee_earner'] },
    );

    await runAsActionActor(
      'P-000003',
      async () => {
        const prodAllowedByName = await runMatterConflictSearchRecord(
          { parties: searchParties },
          'P-000003',
        );
        expect(prodAllowedByName.errors).toBeUndefined();
        expect(prodAllowedByName.matches.some((m) => m.matchedRecordId === barrieredOrgId)).toBe(
          true,
        );
        expect(prodAllowedByName.matches.every((m) => !m.restricted)).toBe(true);

        const prodAllowedById = await runMatterConflictSearchRecord(
          { parties: linkedQueryParties },
          'P-000003',
        );
        expect(prodAllowedById.errors).toBeUndefined();
        expect(prodAllowedById.matches.some((m) => m.matchedRecordId === barrieredOrgId)).toBe(
          true,
        );
        expect(prodAllowedById.matches.some((m) => m.matterId === indirectVisibleMatterId)).toBe(
          true,
        );
        expect(
          prodAllowedById.matches.some((m) => m.matchedRecordId === visibleLinkedAffiliateId),
        ).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('matter_save_never_links_party_to_barriered_record', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const partyRepo = getPartyRepository();
    let barrieredPersonId = '';
    let barrieredOrgId = '';
    const barrieredPersonFirst = 'Zephyrus';
    const barrieredPersonSurname = 'Hawthorn-R919';
    const barrieredOrgName = 'Quicksilver Halcyon Ltd R919';

    await runAsActionActor(
      'P-000003',
      async () => {
        const pRes = await savePersonAction(
          { firstName: barrieredPersonFirst, surname: barrieredPersonSurname },
          {},
        );
        barrieredPersonId = (pRes as { person: Person }).person.id;
        const oRes = await saveOrganisationAction({ legalName: barrieredOrgName }, {});
        barrieredOrgId = (oRes as { organisation: Organisation }).organisation.id;
        const bRes = await createInformationBarrierAction({
          name: 'R919 Matter Save Link Block',
          reason: 'Prevent auto-linking barriered parties on matter save',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'person', targetId: barrieredPersonId },
            { targetType: 'organisation', targetId: barrieredOrgId },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const ctxBlocked = testTenantCtx('P-000002');
    const seedTemplate = cloneSeedMatterTemplate();
    const seedMatterFieldValues = structuredClone(
      createSeedStore().matters[0]!.fieldValues,
    );
    let unbarrieredClientId = '';
    await runAsActionActor(
      'P-000002',
      async () => {
        const unbarrieredClientRes = await saveOrganisationAction(
          { legalName: 'Visible Client R919 Co' },
          {},
        );
        expect(isActionDenied(unbarrieredClientRes)).toBe(false);
        unbarrieredClientId = (unbarrieredClientRes as { organisation: Organisation }).organisation.id;

        // 1. Typing exact names with linkedRecordId: null creates fresh records and NEVER links barriered IDs,
        //    while conflict detection still flags restricted hits cleanly.
        const saveRes = await saveMatterRecord(
          {
            ...seedTemplate,
            fieldValues: structuredClone(seedMatterFieldValues),
            engagementLetterStatus: 'Drafting',
            title: 'Unlinked Exact Name Party Matter R919',
            clientId: unbarrieredClientId,
            responsiblePartnerId: 'P-000002',
            supervisingPartnerId: 'P-000002',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000002'],
            parties: [
              {
                id: 'mp-r919-p',
                name: `${barrieredPersonFirst} ${barrieredPersonSurname}`,
                role: 'Opponent',
                entityType: 'person',
                linkedRecordId: null,
              },
              {
                id: 'mp-r919-o',
                name: barrieredOrgName,
                role: 'Third Party',
                entityType: 'organisation',
                linkedRecordId: null,
              },
            ],
          },
          { byId: 'P-000002', saveMode: 'draft' },
        );
        if (!saveRes.matter) {
          throw new Error(`Expected saved matter, got: ${JSON.stringify(saveRes)}`);
        }
        const linkedPartyPerson = saveRes.matter.parties.find((pt) => pt.id === 'mp-r919-p');
        const linkedPartyOrg = saveRes.matter.parties.find((pt) => pt.id === 'mp-r919-o');
        expect(linkedPartyPerson?.linkedRecordId).toBeTruthy();
        expect(linkedPartyPerson?.linkedRecordId).not.toBe(barrieredPersonId);
        expect(linkedPartyOrg?.linkedRecordId).toBeTruthy();
        expect(linkedPartyOrg?.linkedRecordId).not.toBe(barrieredOrgId);
        const conflictSearchRes = await runMatterConflictSearchRecord(
          {
            currentMatterId: saveRes.matter.id,
            parties: saveRes.matter.parties.map((pt) => ({
              id: pt.id,
              name: pt.name,
              role: pt.role ?? 'Party',
              entityType: pt.entityType ?? 'person',
              linkedRecordId: pt.linkedRecordId ?? null,
            })),
          },
          'P-000002',
        );
        expect(conflictSearchRes.matches.some((m) => m.restricted)).toBe(true);
        expect(
          conflictSearchRes.matches.some(
            (m) => m.matchedRecordId === barrieredPersonId || m.matchedRecordId === barrieredOrgId,
          ),
        ).toBe(false);
        const newlyCreatedOrg = await partyRepo.getOrganisationById<Organisation>(
          ctxBlocked,
          linkedPartyOrg!.linkedRecordId!,
        );
        expect(newlyCreatedOrg?.legalName).toBe(barrieredOrgName);

        // 2. Explicitly tampering linkedRecordId or clientId to a barriered ID is refused
        const tamperedPartyPayload: Parameters<typeof saveMatterRecord>[0] = {
          ...seedTemplate,
          fieldValues: structuredClone(seedMatterFieldValues),
          engagementLetterStatus: 'Drafting',
          title: 'Tampered Party Link Matter R919',
          clientId: unbarrieredClientId,
          responsiblePartnerId: 'P-000002',
          supervisingPartnerId: 'P-000002',
          leadFeeEarnerId: 'P-000002',
          teamMemberIds: ['P-000002'],
          parties: [
            {
              id: 'mp-r919-tampered',
              name: 'Arbitrary Display Label',
              role: 'Opponent',
              entityType: 'organisation',
              linkedRecordId: barrieredOrgId,
            },
          ],
        };
        const tamperedPartyRes = await saveMatterRecord(
          tamperedPartyPayload,
          { byId: 'P-000002', saveMode: 'draft' },
        );
        expect(tamperedPartyRes.matter).toBeNull();
        expect(tamperedPartyRes.code).toBe('NOT_FOUND');
        expect(tamperedPartyRes.message?.toLowerCase()).not.toContain('barrier');

        const tamperedClientPayload: Parameters<typeof saveMatterRecord>[0] = {
          ...seedTemplate,
          fieldValues: structuredClone(seedMatterFieldValues),
          engagementLetterStatus: 'Drafting',
          title: 'Tampered Client ID Matter R919',
          clientId: barrieredPersonId,
          responsiblePartnerId: 'P-000002',
          supervisingPartnerId: 'P-000002',
          leadFeeEarnerId: 'P-000002',
          teamMemberIds: ['P-000002'],
          parties: [],
        };
        const tamperedClientRes = await saveMatterRecord(
          tamperedClientPayload,
          { byId: 'P-000002', saveMode: 'draft' },
        );
        expect(tamperedClientRes.matter).toBeNull();
        expect(tamperedClientRes.code).toBe('NOT_FOUND');
        expect(tamperedClientRes.message?.toLowerCase()).not.toContain('barrier');

        // R931: Allow-listed P-000003 succeeds with the IDENTICAL tampered payloads
        await runAsActionActor(
          'P-000003',
          async () => {
            const allowedPartyRes = await saveMatterRecord(tamperedPartyPayload, {
              byId: 'P-000003',
              saveMode: 'draft',
            });
            expect(allowedPartyRes.errors).toBeUndefined();
            expect(allowedPartyRes.matter?.parties[0]?.linkedRecordId).toBe(barrieredOrgId);

            const allowedClientRes = await saveMatterRecord(tamperedClientPayload, {
              byId: 'P-000003',
              saveMode: 'draft',
            });
            expect(allowedClientRes.errors).toBeUndefined();
            expect(allowedClientRes.matter?.clientId).toBe(barrieredPersonId);
          },
          { roles: ['risk_compliance', 'partner'] },
        );
      },
      { roles: ['partner', 'fee_earner'] },
    );
  });

  it('dismiss_duplicate_arbitrary_hidden_id_same_as_missing', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    let barrieredPersonId = '';
    let barrieredOrgId = '';
    let visibleUnmatchedPersonId = '';
    let visibleUnmatchedOrgId = '';
    let visibleKnownDupPersonId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const bPersonRes = await savePersonAction(
          {
            firstName: 'SecretDuplicate',
            surname: 'TargetR920',
            emails: [
              {
                id: 'EM-R920-B1',
                address: 'secret-dup-r920@example.invalid',
                typeId: 'email_type.work',
                isPrimary: true,
              },
            ],
          },
          {},
        );
        barrieredPersonId = (bPersonRes as { person: Person }).person.id;

        // Created before barrier so knownDupPersonId retains barrieredPersonId in possibleMatchIds
        const kDupRes = await savePersonAction(
          {
            firstName: 'SecretDuplicate',
            surname: 'TargetR920',
            emails: [
              {
                id: 'EM-R920-D1',
                address: 'secret-dup-r920@example.invalid',
                typeId: 'email_type.work',
                isPrimary: true,
              },
            ],
          },
          {},
        );
        visibleKnownDupPersonId = (kDupRes as { person: Person }).person.id;

        const bOrgRes = await saveOrganisationAction(
          { legalName: 'Restricted Oracle Corp R920 Ltd' },
          {},
        );
        barrieredOrgId = (bOrgRes as { organisation: Organisation }).organisation.id;

        const vPersonRes = await savePersonAction(
          { firstName: 'UnrelatedClean', surname: 'PersonR920' },
          {},
        );
        visibleUnmatchedPersonId = (vPersonRes as { person: Person }).person.id;

        const vOrgRes = await saveOrganisationAction(
          { legalName: 'Unrelated Clean Org R920 Ltd' },
          {},
        );
        visibleUnmatchedOrgId = (vOrgRes as { organisation: Organisation }).organisation.id;

        const bRes = await createInformationBarrierAction({
          name: 'R920 Oracle Barrier',
          reason: 'Block existence probing via dismissDuplicateMatch',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'person', targetId: barrieredPersonId },
            { targetType: 'organisation', targetId: barrieredOrgId },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await runAsActionActor(
      'P-000002',
      async () => {
        const missingPersonId = 'P-NONEXISTENT-920';
        const hiddenPersonProbe = await dismissDuplicateAction(
          'person',
          visibleUnmatchedPersonId,
          barrieredPersonId,
        );
        const missingPersonProbe = await dismissDuplicateAction(
          'person',
          visibleUnmatchedPersonId,
          missingPersonId,
        );
        expect(isActionDenied(hiddenPersonProbe)).toBe(true);
        expect(isActionDenied(missingPersonProbe)).toBe(true);
        expect((hiddenPersonProbe as { code: string }).code).toBe(
          (missingPersonProbe as { code: string }).code,
        );
        expect(
          (hiddenPersonProbe as { message: string }).message.replace(barrieredPersonId, '<ID>'),
        ).toBe(
          (missingPersonProbe as { message: string }).message.replace(missingPersonId, '<ID>'),
        );
        expect((hiddenPersonProbe as { message: string }).message).toContain('not found');
        expect((hiddenPersonProbe as { message: string }).message).not.toContain('Restricted');

        const missingOrgId = 'O-NONEXISTENT-920';
        const hiddenOrgProbe = await dismissDuplicateAction(
          'organisation',
          visibleUnmatchedOrgId,
          barrieredOrgId,
        );
        const missingOrgProbe = await dismissDuplicateAction(
          'organisation',
          visibleUnmatchedOrgId,
          missingOrgId,
        );
        expect(isActionDenied(hiddenOrgProbe)).toBe(true);
        expect(isActionDenied(missingOrgProbe)).toBe(true);
        expect((hiddenOrgProbe as { code: string }).code).toBe(
          (missingOrgProbe as { code: string }).code,
        );
        expect(
          (hiddenOrgProbe as { message: string }).message.replace(barrieredOrgId, '<ID>'),
        ).toBe(
          (missingOrgProbe as { message: string }).message.replace(missingOrgId, '<ID>'),
        );
        expect((hiddenOrgProbe as { message: string }).message).toContain('not found');

        // Contrast: when barrieredPersonId IS an actual possibleMatchId on visibleKnownDupPersonId, keep restricted message
        const knownDupRefusal = await dismissDuplicateAction(
          'person',
          visibleKnownDupPersonId,
          barrieredPersonId,
        );
        expect(isActionDenied(knownDupRefusal)).toBe(true);
        expect((knownDupRefusal as { message: string }).message).toBe(
          'Restricted duplicate matches must be referred to Risk & Compliance.',
        );
      },
      { roles: ['admin', 'partner'], mfaVerified: true },
    );
  });

  it('docgen_snapshot_and_download_batch_hidden_enquiry_lookup', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const iqRepo = getIntakeQuoteRepository();

    let barrieredClientId = '';
    let walledEnqId = '';
    let visibleEnqId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const orgRes = await saveOrganisationAction(
          { legalName: 'R924 Batched Enquiry Client Ltd' },
          {},
        );
        barrieredClientId = (orgRes as { organisation: Organisation }).organisation.id;

        const templateEnq = structuredClone(loadCommittedSeedStore().enquiries[0]!);
        const visEnqRes = await saveEnquiryRecord(
          {
            ...templateEnq,
            firstName: 'Visible',
            lastName: 'DocGenR924',
            callingOnBehalfOf: 'Visible Co R924',
            linkedPersonId: null,
            linkedOrganisationId: null,
            convertedMatterId: null,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003' },
        );
        visibleEnqId = visEnqRes.enquiry!.id;

        const wallEnqRes = await saveEnquiryRecord(
          {
            ...templateEnq,
            firstName: 'Walled',
            lastName: 'DocGenR924',
            callingOnBehalfOf: 'R924 Batched Enquiry Client Ltd',
            linkedPersonId: null,
            linkedOrganisationId: barrieredClientId,
            convertedMatterId: null,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003' },
        );
        walledEnqId = wallEnqRes.enquiry!.id;

        const bRes = await createInformationBarrierAction({
          name: 'R924 Enquiry Doc Barrier',
          reason: 'Batch enquiry doc visibility check',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: barrieredClientId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const makeSession = (personId: string, roles: string[]) =>
      verifySignedEntraSessionCookie(
        createSignedEntraSessionCookie({
          personId,
          oid: `00000000-0000-4000-8000-${personId.replace(/\D/g, '').padStart(12, '0')}`,
          tid: '00000000-0000-4000-8000-000000000099',
          tenantId: ctx3.tenantId,
          sub: personId,
          email: `${personId.toLowerCase()}@notalawfirm.example`,
          displayName: `Actor ${personId}`,
          entraRoles: roles,
          mappedRoles: roles,
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString(),
        }),
      )!;

    const p1Session = makeSession('P-000001', ['partner', 'fee_earner']);
    const p2Session = makeSession('P-000002', ['partner', 'fee_earner']);

    setTestEntraSessionOverride(p1Session);
    let hostInit: Awaited<ReturnType<typeof getInitializedDocGenContext>>;
    try {
      hostInit = await getInitializedDocGenContext('P-000001', p1Session);
    } finally {
      setTestEntraSessionOverride(undefined);
    }

    const visDocId = 'DOC-R924-VIS';
    const wallDocId = 'DOC-R924-WALL';
    const blobVis = await hostInit.storage.putObject(hostInit.ctx, {
      category: 'documents',
      objectId: visDocId,
      fileName: 'vis-r924.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: new Uint8Array([80, 75, 3, 4, 1, 1]),
    });
    const blobWall = await hostInit.storage.putObject(hostInit.ctx, {
      category: 'documents',
      objectId: wallDocId,
      fileName: 'wall-r924.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: new Uint8Array([80, 75, 3, 4, 2, 2]),
    });

    await hostInit.repo.putDocument(hostInit.ctx, {
      id: visDocId,
      tenantId: hostInit.ctx.tenantId,
      templateId: 'TPL-R924',
      templateVersionId: 'TPLV-R924',
      templateVersionNumber: 1,
      title: 'Visible Enquiry Doc R924',
      fileName: 'vis-r924.docx',
      documentType: 'letter',
      templateName: 'TPL-R924',
      outputFormat: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 6,
      fileSha256: blobVis.sha256,
      storageProvider: 'local-fs',
      storageKey: blobVis.blobKey,
      primaryMatterId: null,
      primaryEnquiryId: visibleEnqId,
      generatedByUserId: 'P-000001',
      generatedAt: '2026-11-30T10:00:00.000Z',
      isDeleted: false,
    });
    await hostInit.repo.putDocument(hostInit.ctx, {
      id: wallDocId,
      tenantId: hostInit.ctx.tenantId,
      templateId: 'TPL-R924',
      templateVersionId: 'TPLV-R924',
      templateVersionNumber: 1,
      title: 'Walled Multi-Enquiry Doc R924',
      fileName: 'wall-r924.docx',
      documentType: 'letter',
      templateName: 'TPL-R924',
      outputFormat: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 6,
      fileSha256: blobWall.sha256,
      storageProvider: 'local-fs',
      storageKey: blobWall.blobKey,
      primaryMatterId: null,
      primaryEnquiryId: walledEnqId,
      generatedByUserId: 'P-000001',
      generatedAt: '2026-11-30T10:05:00.000Z',
      isDeleted: false,
    });
    await hostInit.repo.putDocumentLink(hostInit.ctx, {
      id: 'DL-R924-VIS',
      tenantId: hostInit.ctx.tenantId,
      documentId: wallDocId,
      entityType: 'enquiry',
      entityId: visibleEnqId,
      linkRole: 'source_enquiry',
      createdAt: '2026-11-30T10:05:00.000Z',
    });

    // Ensure repo singleton is warm before spying
    expect((await iqRepo.listHiddenEnquiryIds(ctx3, 'P-000001', { ids: [visibleEnqId] })).length).toBe(0);

    setTestEntraSessionOverride(p2Session);
    let p2Init: Awaited<ReturnType<typeof getInitializedDocGenContext>>;
    try {
      p2Init = await getInitializedDocGenContext('P-000002', p2Session);
    } finally {
      setTestEntraSessionOverride(undefined);
    }
    const p2TokWall = await p2Init.storage.issueScopedDownloadToken(
      p2Init.ctx,
      { documentId: wallDocId, blobKey: blobWall.blobKey, fileName: 'wall-r924.docx' },
      300,
    );

    const p1TokWall = await hostInit.storage.issueScopedDownloadToken(
      hostInit.ctx,
      { documentId: wallDocId, blobKey: blobWall.blobKey, fileName: 'wall-r924.docx' },
      300,
    );

    const getSpy = vi.spyOn(TenantIntakeQuoteRepository.prototype, 'getEnquiryById');
    const batchSpy = vi.spyOn(TenantIntakeQuoteRepository.prototype, 'listHiddenEnquiryIds');
    try {
      setTestEntraSessionOverride(p2Session);
      const p2Snap = await getDocumentGenerationSnapshotForUser('P-000002', p2Session);
      expect(isActionDenied(p2Snap)).toBe(false);
      if (!isActionDenied(p2Snap)) {
        expect(p2Snap.documents.some((d) => d.id === visDocId)).toBe(true);
        expect(p2Snap.documents.some((d) => d.id === wallDocId)).toBe(false);
      }

      await expect(
        downloadGeneratedDocumentService(wallDocId, 'P-000002', p2Session),
      ).rejects.toThrow(/DOCUMENT_ACCESS_DENIED/);

      const routeDenied = await getDocumentDownloadRoute(
        new NextRequest(
          `http://localhost:3000/api/documents/download?token=${encodeURIComponent(p2TokWall.token)}`,
        ),
      );
      expect(routeDenied.status).toBe(404);

      // Positive control: allow-listed P-000001 sees both docs and succeeds on download service & HTTP route
      setTestEntraSessionOverride(p1Session);
      const p1Snap = await getDocumentGenerationSnapshotForUser('P-000001', p1Session);
      expect(isActionDenied(p1Snap)).toBe(false);
      if (!isActionDenied(p1Snap)) {
        expect(p1Snap.documents.some((d) => d.id === visDocId)).toBe(true);
        expect(p1Snap.documents.some((d) => d.id === wallDocId)).toBe(true);
      }
      const p1Download = await downloadGeneratedDocumentService(wallDocId, 'P-000001', p1Session);
      expect(p1Download.fileName).toBe('wall-r924.docx');
      const routeAllowed = await getDocumentDownloadRoute(
        new NextRequest(
          `http://localhost:3000/api/documents/download?token=${encodeURIComponent(p1TokWall.token)}`,
        ),
      );
      expect(routeAllowed.status).toBe(200);

      expect(getSpy).toHaveBeenCalledTimes(0);
      expect(batchSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
      const multiEnqBatches = batchSpy.mock.calls.filter(
        (call) =>
          Array.isArray(call[2]?.ids) &&
          call[2]!.ids!.includes(visibleEnqId) &&
          call[2]!.ids!.includes(walledEnqId),
      );
      expect(multiEnqBatches.length).toBeGreaterThanOrEqual(4);
    } finally {
      setTestEntraSessionOverride(undefined);
      getSpy.mockRestore();
      batchSpy.mockRestore();
    }
  });

  it('pms_rollups_hide_barriered_client_without_client_pms_link', async () => {
    const { getFirmFinance, getPmsAdminSnapshot } = await import('@/server/financeServices');
    await resetAllDemoData('P-000001', testDataResetContext());
    const ctx = testTenantCtx('P-000001');
    const pmsRepo = getPmsRepository();
    const partyRepo = getPartyRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    try {
      const baselineFirm = await getFirmFinance('P-000001');
      expect(isActionDenied(baselineFirm)).toBe(false);
      if (isActionDenied(baselineFirm)) return;

      const bayBaseline = baselineFirm.allClientFins.find((c) => c.client_code === 'BAY001');
      const briBaseline = baselineFirm.allClientFins.find((c) => c.client_code === 'BRI001');
      const priBaseline = baselineFirm.allClientFins.find((c) => c.client_code === 'PRI001');
      expect(bayBaseline).toBeDefined();
      expect(briBaseline).toBeDefined();
      expect(priBaseline).toBeDefined();

      // Remove ALL PMS links for BAY001 (client + matter) so ONLY organisations.legal_name /
      // company_number connects O-000004 to pms_clients.BAY001.
      const allLinks = await pmsRepo.listPmsLinks<import('@/domain/types').PmsLink>(ctx);
      for (const link of allLinks) {
        if (
          (link.entityType === 'organisation' && link.onesquaredId === 'O-000004') ||
          (link.entityType === 'matter' && link.pmsCode.startsWith('BAY001-')) ||
          (link.entityType === 'organisation' && link.onesquaredId === 'O-000003') ||
          (link.entityType === 'person' && link.onesquaredId === 'P-000015')
        ) {
          await pmsRepo.deletePmsLinkById(testDataResetContext(), link.id);
        }
      }

      // Also verify the people name SQL filter (concat_ws(' ', first_name, surname) = client_name)
      // against an unlinked PMS client row with zero pms_links.
      const sjoClient = baselineFirm.allClientFins.find((c) => c.client_code === 'SJO001');
      expect(sjoClient).toBeDefined();
      for (const link of allLinks) {
        if (
          (link.entityType === 'person' && link.onesquaredId === 'P-000037') ||
          (link.entityType === 'matter' && link.pmsCode.startsWith('SJO001-'))
        ) {
          await pmsRepo.deletePmsLinkById(testDataResetContext(), link.id);
        }
      }
      const [sjoFirst, ...sjoRest] = (sjoClient?.client_name ?? 'Sian Jones').trim().split(/\s+/);
      const syntheticMatchPerson = makeClientPerson({
        id: 'PER-SUG3-PMS',
        firstName: sjoFirst ?? 'Sian',
        surname: sjoRest.join(' ') || 'Jones',
        email: 'sug3-pms-match@example.invalid',
      });
      await partyRepo.putPerson(ctx, syntheticMatchPerson);

      // R929: Keep linked PMS clients (both org and person) visible even when an unrelated
      // barriered CRM record shares the exact same name.
      const sameNameLinkedOrgLink = allLinks.find(
        (l) =>
          l.entityType === 'organisation' &&
          l.onesquaredId !== 'O-000004' &&
          l.onesquaredId !== 'O-000003',
      );
      const sameNameLinkedPersonLink = allLinks.find(
        (l) =>
          l.entityType === 'person' &&
          l.onesquaredId !== 'P-000015' &&
          l.onesquaredId !== 'P-000037',
      );
      expect(sameNameLinkedOrgLink).toBeDefined();
      expect(sameNameLinkedPersonLink).toBeDefined();
      const sameNameLinkedOrgClient = baselineFirm.allClientFins.find(
        (c) => c.client_code === sameNameLinkedOrgLink!.pmsCode,
      );
      const sameNameLinkedPersonClient = baselineFirm.allClientFins.find(
        (c) => c.client_code === sameNameLinkedPersonLink!.pmsCode,
      );
      expect(sameNameLinkedOrgClient).toBeDefined();
      expect(sameNameLinkedPersonClient).toBeDefined();

      await partyRepo.putOrganisation(
        ctx,
        makeClientOrganisation('ORG-R929-COLLIDE', sameNameLinkedOrgClient!.client_name),
      );
      const [colFirst, ...colRest] = sameNameLinkedPersonClient!.client_name.trim().split(/\s+/);
      await partyRepo.putPerson(
        ctx,
        makeClientPerson({
          id: 'PER-R929-COLLIDE',
          firstName: colFirst ?? 'Same',
          surname: colRest.join(' ') || 'Name',
          email: 'r929-collide@example.invalid',
        }),
      );

      // Clone admin P-000004 into P-R929-ALLOW-ADM so we test both blocked (P-000004)
      // and allow-listed (P-R929-ALLOW-ADM) callers of getPmsAdminSnapshot.
      const templateAdmin = await partyRepo.getPersonById<Person>(ctx, 'P-000004', {
        includeRestricted: true,
      });
      expect(templateAdmin).not.toBeNull();
      await partyRepo.putPerson(ctx, {
        ...templateAdmin!,
        id: 'P-R929-ALLOW-ADM',
        firstName: 'R929',
        surname: 'AllowAdmin',
        entraObjectId: 'oid-r929-allow-admin',
        email: 'r929-allow-admin@notalawfirm.example',
        emails: [
          {
            id: 'EM-R929-ADM',
            typeId: 'email_type.work',
            address: 'r929-allow-admin@notalawfirm.example',
            isPrimary: true,
          },
        ],
      } as Person);

      // Barrier O-000004 (no pms_links at all -> org name/company match),
      // O-000003 (no client pms_link -> linked matter clientBarrierHiddenMatterCodes),
      // P-000015 (no client pms_link -> linked matter clientBarrierHiddenMatterCodes),
      // PER-SUG3-PMS (no pms_links at all -> person full-name match),
      // and the two colliding same-name CRM entities (ORG-R929-COLLIDE, PER-R929-COLLIDE),
      // allowing P-000001 and P-R929-ALLOW-ADM while denying P-000009 (finance:view) and P-000004 (admin).
      for (const def of [
        { targetType: 'organisation' as const, targetId: 'O-000004', name: 'Bay Barrier' },
        { targetType: 'organisation' as const, targetId: 'O-000003', name: 'Brightwater Barrier' },
        { targetType: 'person' as const, targetId: 'P-000015', name: 'Price Barrier' },
        { targetType: 'person' as const, targetId: 'PER-SUG3-PMS', name: 'SJO Name Match Barrier' },
        { targetType: 'organisation' as const, targetId: 'ORG-R929-COLLIDE', name: 'R929 Collide Org Barrier' },
        { targetType: 'person' as const, targetId: 'PER-R929-COLLIDE', name: 'R929 Collide Person Barrier' },
      ]) {
        await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.createBarrierInTx(tx, ctx, {
            name: def.name,
            reason: 'Suggestion 3 / R929 test barrier',
            sourceKind: 'manual',
            createdByPersonId: 'P-000003',
            approvedByPersonId: 'P-000003',
            targets: [{ targetType: def.targetType, targetId: def.targetId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-R929-ALLOW-ADM', effect: 'allow' },
            ],
          }),
        );
      }

      const allowedFirm = await getFirmFinance('P-000001');
      const blockedFirm = await getFirmFinance('P-000009');
      expect(isActionDenied(allowedFirm)).toBe(false);
      expect(isActionDenied(blockedFirm)).toBe(false);
      if (isActionDenied(allowedFirm) || isActionDenied(blockedFirm)) return;

      // Positive control: allow-listed P-000001 (holds finance:view) still sees all 4 clients + linked clients.
      expect(allowedFirm.allClientFins.some((c) => c.client_code === 'BAY001')).toBe(true);
      expect(allowedFirm.allClientFins.some((c) => c.client_code === 'BRI001')).toBe(true);
      expect(allowedFirm.allClientFins.some((c) => c.client_code === 'PRI001')).toBe(true);
      expect(allowedFirm.allClientFins.some((c) => c.client_code === 'SJO001')).toBe(true);
      expect(
        allowedFirm.allClientFins.some((c) => c.client_code === sameNameLinkedOrgClient!.client_code),
      ).toBe(true);
      expect(
        allowedFirm.allClientFins.some(
          (c) => c.client_code === sameNameLinkedPersonClient!.client_code,
        ),
      ).toBe(true);

      // Blocked finance:view actor (P-000009) sees none of the 4 barriered clients despite
      // missing client pms_links, while BOTH same-name linked clients stay visible!
      expect(blockedFirm.allClientFins.some((c) => c.client_code === 'BAY001')).toBe(false);
      expect(blockedFirm.allClientFins.some((c) => c.client_code === 'BRI001')).toBe(false);
      expect(blockedFirm.allClientFins.some((c) => c.client_code === 'PRI001')).toBe(false);
      expect(blockedFirm.allClientFins.some((c) => c.client_code === 'SJO001')).toBe(false);
      expect(
        blockedFirm.allClientFins.some((c) => c.client_code === sameNameLinkedOrgClient!.client_code),
      ).toBe(true);
      expect(
        blockedFirm.allClientFins.some(
          (c) => c.client_code === sameNameLinkedPersonClient!.client_code,
        ),
      ).toBe(true);

      // Firm-wide rollups also exclude revenue from those unlinked barriered clients.
      expect(blockedFirm.pmsDepartmentFinancials.firmTotal.billedThisYear).toBeLessThan(
        allowedFirm.pmsDepartmentFinancials.firmTotal.billedThisYear,
      );
      expect(blockedFirm.pmsMonthlyFeesBilled.yearToDateTotal).toBeLessThan(
        allowedFirm.pmsMonthlyFeesBilled.yearToDateTotal,
      );

      // R929: getPmsAdminSnapshot uses the exact same hidden set as getFirmFinance
      const allowedAdminSnap = await runAsActionActor(
        'P-R929-ALLOW-ADM',
        () => getPmsAdminSnapshot('P-R929-ALLOW-ADM'),
        { roles: ['admin'], mfaVerified: true },
      );
      const blockedAdminSnap = await runAsActionActor(
        'P-000004',
        () => getPmsAdminSnapshot('P-000004'),
        { roles: ['admin'], mfaVerified: true },
      );
      expect(isActionDenied(allowedAdminSnap)).toBe(false);
      expect(isActionDenied(blockedAdminSnap)).toBe(false);
      if (isActionDenied(allowedAdminSnap) || isActionDenied(blockedAdminSnap)) return;

      for (const code of ['BAY001', 'BRI001', 'PRI001', 'SJO001']) {
        expect(allowedAdminSnap.pmsClients.some((c) => c.client_code === code)).toBe(true);
        expect(blockedAdminSnap.pmsClients.some((c) => c.client_code === code)).toBe(false);
        expect(blockedAdminSnap.pmsMatters.some((m) => m.client_code === code)).toBe(false);
      }
      expect(
        blockedAdminSnap.pmsClients.some(
          (c) => c.client_code === sameNameLinkedOrgClient!.client_code,
        ),
      ).toBe(true);
      expect(
        blockedAdminSnap.pmsClients.some(
          (c) => c.client_code === sameNameLinkedPersonClient!.client_code,
        ),
      ).toBe(true);
    } finally {
      await resetAllDemoData('P-000001', testDataResetContext());
    }
  });

  it('matter_save_via_barriered_enquiry_id_refused_and_enquiry_link_unchanged', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const adminCtx = testTenantCtx('P-000003');
    const partyRepo = getPartyRepository();
    const intakeRepo = getIntakeQuoteRepository();

    let barrieredPersonId = '';
    let hiddenEnquiryId = '';
    let visibleOrgId = '';
    const uniqueEmail = 'r925-barriered-client@example.invalid';

    await runAsActionActor(
      'P-000003',
      async () => {
        const pRes = await savePersonAction(
          {
            firstName: 'Seren',
            surname: 'R925Barriered',
            emails: [{ id: 'em-r925', typeId: 'email_type.work', address: uniqueEmail, isPrimary: true }],
          } as never,
          {},
        );
        expect(isActionDenied(pRes)).toBe(false);
        barrieredPersonId = (pRes as { person: Person }).person.id;

        const oRes = await saveOrganisationAction({ legalName: 'Visible Org R925 Ltd' }, {});
        expect(isActionDenied(oRes)).toBe(false);
        visibleOrgId = (oRes as { organisation: Organisation }).organisation.id;

        // Create enquiry BEFORE applying the barrier on barrieredPersonId so P-000003
        // can link barrieredPersonId cleanly; promoteEnquiryPersonId would otherwise create
        // a new unbarriered Person and overwrite linkedPersonId when P-000002 cannot see it.
        const enqRes = await saveEnquiryRecord(
          {
            takenById: 'P-000003',
            channelId: 'enquiry_channel.phone',
            firstName: 'Seren',
            lastName: 'R925Barriered',
            callingOnBehalfOf: '',
            email: uniqueEmail,
            phone: '029 2018 9250',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R925 Protected Enquiry',
            notes: 'Protected enquiry for Seren R925Barriered',
            linkedPersonId: barrieredPersonId,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003' },
        );
        expect(enqRes.errors).toBeUndefined();
        hiddenEnquiryId = enqRes.enquiry!.id;

        const bRes = await createInformationBarrierAction({
          name: 'R925 Enquiry Promotion Block',
          reason: 'Block matter save promotion through barriered enquiry',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: barrieredPersonId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
    );

    const enqBefore = await intakeRepo.getEnquiryById<Enquiry>(
      adminCtx,
      hiddenEnquiryId,
      { includeRestricted: true },
    );
    expect(enqBefore?.linkedPersonId).toBe(barrieredPersonId);
    const peopleCountBefore = (
      await partyRepo.listAllPeople<Person>(adminCtx, { includeRestricted: true })
    ).length;

    const seedTemplate = cloneSeedMatterTemplate();
    const seedMatterFieldValues = structuredClone(
      createSeedStore().matters[0]!.fieldValues,
    );
    const buildPayload = (
      overrides: Partial<Parameters<typeof saveMatterRecord>[0]>,
    ): Parameters<typeof saveMatterRecord>[0] => ({
      ...seedTemplate,
      fieldValues: structuredClone(seedMatterFieldValues),
      engagementLetterStatus: 'Drafting',
      title: 'R925 Enquiry Promotion Check',
      clientId: visibleOrgId,
      additionalClientIds: [],
      instructingContactId: null,
      billingContactId: null,
      referrerContactId: null,
      sourceEnquiryId: null,
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000002',
      teamMemberIds: ['P-000001', 'P-000002'],
      parties: [],
      ...overrides,
    });

    const fieldCases: Array<{
      name: string;
      payload: Parameters<typeof saveMatterRecord>[0];
      checkAllowed?: boolean;
    }> = [
      {
        name: 'clientId',
        payload: buildPayload({ clientId: hiddenEnquiryId }),
        checkAllowed: true,
      },
      {
        name: 'additionalClientIds',
        payload: buildPayload({ additionalClientIds: [hiddenEnquiryId] }),
        checkAllowed: true,
      },
      {
        name: 'instructingContactId',
        payload: buildPayload({ instructingContactId: hiddenEnquiryId }),
      },
      {
        name: 'billingContactId',
        payload: buildPayload({ billingContactId: hiddenEnquiryId }),
      },
      {
        name: 'referrerContactId',
        payload: buildPayload({ referrerContactId: hiddenEnquiryId }),
      },
      {
        name: 'parties[].linkedRecordId',
        payload: buildPayload({
          parties: [
            {
              id: 'mp-r925-enq',
              name: 'Enquiry Link Party',
              role: 'Opponent',
              entityType: 'person',
              linkedRecordId: hiddenEnquiryId,
            },
          ],
        }),
        checkAllowed: true,
      },
      {
        name: 'sourceEnquiryId',
        payload: buildPayload({ sourceEnquiryId: hiddenEnquiryId }),
      },
    ];

    // Blocked user P-000002 is refused identically to a missing enquiry across every field
    let missingRefCode = '';
    let missingRefMessage = '';
    await runAsActionActor(
      'P-000002',
      async () => {
        const missingRes = await saveMatterRecord(
          buildPayload({ clientId: 'ENQ-MISSING-9999' }),
          { byId: 'P-000002', saveMode: 'draft' },
        );
        expect(missingRes.matter).toBeNull();
        expect(missingRes.code).toBe('NOT_FOUND');
        missingRefCode = missingRes.code!;
        missingRefMessage = missingRes.message ?? '';
        expect(missingRefMessage.toLowerCase()).not.toContain('barrier');

        for (const fieldCase of fieldCases) {
          const deniedRes = await saveMatterRecord(fieldCase.payload, {
            byId: 'P-000002',
            saveMode: 'draft',
          });
          expect(deniedRes.matter).toBeNull();
          expect(deniedRes.code).toBe(missingRefCode);
          expect(deniedRes.message).toBe(missingRefMessage);
          expect(deniedRes.errors?.parties).toBe(missingRefMessage);
        }
      },
      { roles: ['partner', 'fee_earner'] },
    );

    const enqAfterBlocked = await intakeRepo.getEnquiryById<Enquiry>(
      adminCtx,
      hiddenEnquiryId,
      { includeRestricted: true },
    );
    expect(enqAfterBlocked?.linkedPersonId).toBe(barrieredPersonId);
    const peopleCountAfterBlocked = (
      await partyRepo.listAllPeople<Person>(adminCtx, { includeRestricted: true })
    ).length;
    expect(peopleCountAfterBlocked).toBe(peopleCountBefore);

    // Positive control: allow-listed P-000001 succeeds with the identical payloads
    await runAsActionActor(
      'P-000001',
      async () => {
        for (const fieldCase of fieldCases.filter((c) => c.checkAllowed)) {
          const allowedRes = await saveMatterRecord(fieldCase.payload, {
            byId: 'P-000001',
            saveMode: 'draft',
          });
          expect(allowedRes.errors).toBeUndefined();
          expect(allowedRes.matter).not.toBeNull();
        }
      },
      { roles: ['partner', 'fee_earner'] },
    );
    const enqAfterAllowed = await intakeRepo.getEnquiryById<Enquiry>(
      adminCtx,
      hiddenEnquiryId,
      { includeRestricted: true },
    );
    expect(enqAfterAllowed?.linkedPersonId).toBe(barrieredPersonId);
  });

  it('task_linked_to_key_date_on_barriered_enquiry_refused_on_save_take_comment', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const kdRepo = getKeyDateRepository();
    const taskRepo = getTaskWorkflowRepository();

    let barrieredPersonId = '';
    let hiddenEnquiryId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const pRes = await savePersonAction(
          { firstName: 'R926', surname: 'EnquiryClient' },
          {},
        );
        expect(isActionDenied(pRes)).toBe(false);
        barrieredPersonId = (pRes as { person: Person }).person.id;

        const enqRes = await saveEnquiryRecord(
          {
            takenById: 'P-000003',
            channelId: 'enquiry_channel.phone',
            firstName: 'R926',
            lastName: 'EnquiryClient',
            callingOnBehalfOf: '',
            email: 'r926-client@example.invalid',
            phone: '029 2018 9260',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R926 Hidden Enquiry With Key Date',
            notes: 'Hidden enquiry for key date task check',
            linkedPersonId: barrieredPersonId,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003' },
        );
        expect(enqRes.errors).toBeUndefined();
        hiddenEnquiryId = enqRes.enquiry!.id;

        const bRes = await createInformationBarrierAction({
          name: 'R926 Enquiry KeyDate Task Wall',
          reason: 'Hide enquiry key dates and linked tasks from blocked users',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: barrieredPersonId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
    );

    const kdEnq = makeSampleKeyDate({
      id: 'KD-R926-ENQ-1',
      matterId: undefined,
      enquiryId: hiddenEnquiryId,
      title: 'R926 Hidden Enquiry Key Date',
    });
    await kdRepo.putKeyDate(testTenantCtx('P-000001'), kdEnq, { expectedVersion: null });

    let fieldLinkedTaskId = '';
    let recordLinkedTaskId = '';
    await runAsActionActor(
      'P-000001',
      async () => {
        const tfRes = await saveTaskRecord(
          {
            title: 'R926 Field-Linked Task',
            dueAt: '2026-12-20',
            assignedTeamId: 'TM-000009',
            assignedPersonId: null,
            linkedKeyDateId: kdEnq.id,
            linkedRecords: [],
          },
          'P-000001',
        );
        expect(isActionDenied(tfRes)).toBe(false);
        fieldLinkedTaskId = tfRes.task!.id;

        const trBaseRes = await saveTaskRecord(
          {
            title: 'R926 Record-Linked Task',
            dueAt: '2026-12-20',
            assignedTeamId: 'TM-000009',
            assignedPersonId: null,
            linkedRecords: [],
          },
          'P-000001',
        );
        expect(isActionDenied(trBaseRes)).toBe(false);
        recordLinkedTaskId = trBaseRes.task!.id;
        await taskRepo.putTask(testTenantCtx('P-000001'), {
          ...trBaseRes.task!,
          linkedKeyDateId: null,
          linkedRecords: [{ recordType: 'key_date' as never, recordId: kdEnq.id }],
        });
      },
      { roles: ['partner', 'fee_earner'] },
    );

    const newFieldTaskPayload = {
      title: 'R926 New Field KeyDate Task',
      dueAt: '2026-12-22',
      assignedTeamId: 'TM-000009',
      assignedPersonId: null,
      linkedKeyDateId: kdEnq.id,
      linkedRecords: [],
    };
    const newRecordTaskPayload = {
      title: 'R926 New Record KeyDate Task',
      dueAt: '2026-12-22',
      assignedTeamId: 'TM-000009',
      assignedPersonId: null,
      linkedRecords: [{ recordType: 'key_date' as never, recordId: kdEnq.id }],
    };
    const buildEditPayload = (taskId: string) => ({
      id: taskId,
      title: 'R926 Edited Enquiry KeyDate Task',
      dueAt: '2026-12-23',
      assignedTeamId: 'TM-000009',
    });

    // Blocked user P-000002 is refused on create, edit, take, and comment for both forms
    await runAsActionActor(
      'P-000002',
      async () => {
        const createFieldDenied = await saveTaskRecord(newFieldTaskPayload, 'P-000002');
        expect(createFieldDenied.code).toBe('FORBIDDEN');

        const createRecordDenied = await saveTaskRecord(newRecordTaskPayload, 'P-000002');
        expect(createRecordDenied.code).toBe('FORBIDDEN');

        for (const taskId of [fieldLinkedTaskId, recordLinkedTaskId]) {
          const editDenied = await saveTaskRecord(buildEditPayload(taskId), 'P-000002');
          expect(editDenied.code).toBe('FORBIDDEN');

          const takeDenied = await takeTaskRecord(taskId, 'P-000002');
          expect(takeDenied.code).toBe('FORBIDDEN');

          const commentDenied = await addTaskCommentRecord(taskId, 'R926 Blocked Comment', 'P-000002');
          expect(commentDenied.code).toBe('FORBIDDEN');
        }
      },
      { roles: ['partner', 'fee_earner'] },
    );

    // Positive control: allow-listed P-000001 succeeds with identical payloads across create, edit, take, comment
    await runAsActionActor(
      'P-000001',
      async () => {
        const createFieldOk = await saveTaskRecord(newFieldTaskPayload, 'P-000001');
        expect(isActionDenied(createFieldOk)).toBe(false);
        expect(createFieldOk.task?.id).toBeTruthy();

        const createRecordOk = await saveTaskRecord(newRecordTaskPayload, 'P-000001');
        expect(isActionDenied(createRecordOk)).toBe(false);
        expect(createRecordOk.task?.id).toBeTruthy();

        for (const taskId of [fieldLinkedTaskId, recordLinkedTaskId]) {
          const editOk = await saveTaskRecord(buildEditPayload(taskId), 'P-000001');
          expect(isActionDenied(editOk)).toBe(false);
          expect(editOk.task?.title).toBe('R926 Edited Enquiry KeyDate Task');

          const takeOk = await takeTaskRecord(taskId, 'P-000001');
          expect(isActionDenied(takeOk)).toBe(false);

          const commentOk = await addTaskCommentRecord(taskId, 'R926 Allowed Comment', 'P-000001');
          expect(isActionDenied(commentOk)).toBe(false);
          expect(commentOk.task?.comments.some((c) => c.text === 'R926 Allowed Comment')).toBe(true);
        }
      },
      { roles: ['partner', 'fee_earner'] },
    );
  });

  it('matter_save_barriered_and_missing_party_ids_indistinguishable', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    let barrieredPersonId = '';
    let barrieredOrgId = '';
    let visibleClientId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const pRes = await savePersonAction({ firstName: 'R927', surname: 'ShieldedPerson' }, {});
        barrieredPersonId = (pRes as { person: Person }).person.id;
        const oRes = await saveOrganisationAction({ legalName: 'R927 Shielded Org Ltd' }, {});
        barrieredOrgId = (oRes as { organisation: Organisation }).organisation.id;
        const visRes = await saveOrganisationAction({ legalName: 'R927 Visible Client Ltd' }, {});
        visibleClientId = (visRes as { organisation: Organisation }).organisation.id;

        const bRes = await createInformationBarrierAction({
          name: 'R927 Party Oracle Block',
          reason: 'Verify hidden and missing party IDs produce identical outcomes',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'person', targetId: barrieredPersonId },
            { targetType: 'organisation', targetId: barrieredOrgId },
          ],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const seedTemplate = cloneSeedMatterTemplate();
    const seedMatterFieldValues = structuredClone(
      createSeedStore().matters[0]!.fieldValues,
    );
    const buildPayload = (
      overrides: Partial<Parameters<typeof saveMatterRecord>[0]>,
    ): Parameters<typeof saveMatterRecord>[0] => ({
      ...seedTemplate,
      fieldValues: structuredClone(seedMatterFieldValues),
      engagementLetterStatus: 'Drafting',
      title: 'R927 Oracle Indistinguishability Check',
      clientId: visibleClientId,
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000002',
      teamMemberIds: ['P-000001', 'P-000002'],
      parties: [],
      ...overrides,
    });

    const barrieredClientPayload = buildPayload({ clientId: barrieredPersonId });
    const missingClientPayload = buildPayload({ clientId: 'P-DOES-NOT-EXIST-927' });
    const barrieredPartyPayload = buildPayload({
      parties: [
        {
          id: 'mp-r927-1',
          name: 'Unrelated Display Label',
          role: 'Opponent',
          entityType: 'organisation',
          linkedRecordId: barrieredOrgId,
        },
      ],
    });
    const missingPartyPayload = buildPayload({
      parties: [
        {
          id: 'mp-r927-2',
          name: 'Unrelated Display Label',
          role: 'Opponent',
          entityType: 'organisation',
          linkedRecordId: 'ORG-DOES-NOT-EXIST-927',
        },
      ],
    });
    const barrieredAdditionalPayload = buildPayload({ additionalClientIds: [barrieredOrgId] });
    const missingAdditionalPayload = buildPayload({ additionalClientIds: ['ORG-MISSING-927'] });
    const barrieredContactPayload = buildPayload({ instructingContactId: barrieredPersonId });
    const missingContactPayload = buildPayload({ instructingContactId: 'P-MISSING-927' });
    const makeConflictCheckWithParty = (id: string, linkedRecordId: string) => ({
      status: 'Cleared' as const,
      outcomeLabel: 'Cleared by fee earner' as const,
      declarationConfirmed: true,
      reviewerMessage: '',
      lastRunAtDisplay: '01 Dec 2026',
      lastRunById: 'P-000001',
      lastRunByName: 'Partner One',
      submittedAtDisplay: '01 Dec 2026',
      submittedById: 'P-000001',
      submittedByName: 'Partner One',
      approvedAtDisplay: null,
      approvedById: null,
      approvedByName: null,
      parties: [
        {
          id,
          name: 'Unrelated Conflict Label',
          entityType: 'organisation' as const,
          role: 'Opponent',
          linkedRecordId,
        },
      ],
      matches: [],
      comments: [],
      runs: [],
    });
    const barrieredConflictPartyPayload = buildPayload({
      conflictCheckRecord: makeConflictCheckWithParty('cp-r927-1', barrieredOrgId),
    });
    const missingConflictPartyPayload = buildPayload({
      conflictCheckRecord: makeConflictCheckWithParty('cp-r927-2', 'ORG-CONFLICT-MISSING-927'),
    });

    await runAsActionActor(
      'P-000002',
      async () => {
        const pairs = [
          [barrieredClientPayload, missingClientPayload],
          [barrieredPartyPayload, missingPartyPayload],
          [barrieredAdditionalPayload, missingAdditionalPayload],
          [barrieredContactPayload, missingContactPayload],
          [barrieredConflictPartyPayload, missingConflictPartyPayload],
        ] as const;

        for (const [barrieredPayload, missingPayload] of pairs) {
          const barrieredRes = await saveMatterRecord(barrieredPayload, {
            byId: 'P-000002',
            saveMode: 'draft',
          });
          const missingRes = await saveMatterRecord(missingPayload, {
            byId: 'P-000002',
            saveMode: 'draft',
          });
          expect(barrieredRes.matter).toBeNull();
          expect(missingRes.matter).toBeNull();
          expect(barrieredRes.code).toBe('NOT_FOUND');
          expect(missingRes.code).toBe('NOT_FOUND');
          expect(barrieredRes.code).toBe(missingRes.code);
          expect(barrieredRes.message).toBe(missingRes.message);
          expect(barrieredRes.errors).toEqual(missingRes.errors);
          expect(barrieredRes.message?.toLowerCase()).not.toContain('barrier');
        }
      },
      { roles: ['partner', 'fee_earner'] },
    );

    // Positive control: allow-listed P-000001 succeeds with the exact same barriered payloads
    await runAsActionActor(
      'P-000001',
      async () => {
        for (const payload of [
          barrieredClientPayload,
          barrieredPartyPayload,
          barrieredAdditionalPayload,
          barrieredContactPayload,
          barrieredConflictPartyPayload,
        ]) {
          const allowedRes = await saveMatterRecord(payload, {
            byId: 'P-000001',
            saveMode: 'draft',
          });
          expect(allowedRes.errors).toBeUndefined();
          expect(allowedRes.matter).not.toBeNull();
        }
      },
      { roles: ['partner', 'fee_earner'] },
    );
  });

  it('legacy_restricted_hits_collapse_keeps_most_restrictive_decision', () => {
    const serverHit: import('@/domain/types').ConflictCheckMatch = {
      id: 'rm-collapsed-server',
      partyId: 'cp-r930-1',
      partyName: 'Collapsing Restricted Party',
      matchedRecordId: '',
      matchedRecordType: 'matter',
      matchedRecordName: 'Match on a restricted matter',
      matchedOn: 'Restricted matter: refer to Risk',
      whereFound: 'Restricted matter: refer to Risk',
      matterId: null,
      matterNumber: null,
      responsiblePartnerId: null,
      responsiblePartnerName: '',
      dateLabel: '',
      strength: 'Exact',
      note: '',
      restricted: true,
      disposition: 'potential_conflict',
    };
    const makeLegacyHit = (
      id: string,
      reviewerDecision?: 'approve' | 'approve_with_conditions' | 'decline',
    ): import('@/domain/types').ConflictCheckMatch => ({
      ...serverHit,
      id,
      ...(reviewerDecision ? { reviewerDecision } : {}),
    });

    // Regardless of stored array order (and even when serverHit.id matches the less-restrictive legacy ID),
    // collapsing keeps: decline > unreviewed > approve_with_conditions > approve.
    const collapse = (
      serverMatches: import('@/domain/types').ConflictCheckMatch[],
      existingStoredMatches: import('@/domain/types').ConflictCheckMatch[],
    ) =>
      reconcileServerConflictMatches({
        serverMatches,
        existingStoredMatches,
        canReviewConditions: false,
      });

    // 1. approve vs decline (both orders, plus ID collision on the approve record)
    for (const stored of [
      [makeLegacyHit('legacy-a', 'approve'), makeLegacyHit('legacy-b', 'decline')],
      [makeLegacyHit('legacy-b', 'decline'), makeLegacyHit('legacy-a', 'approve')],
      [makeLegacyHit('rm-collapsed-server', 'approve'), makeLegacyHit('legacy-b', 'decline')],
    ]) {
      const [collapsed] = collapse([serverHit], stored);
      expect(collapsed?.reviewerDecision).toBe('decline');
    }

    // 2. approve vs unreviewed -> stays unreviewed so Risk must review again
    for (const stored of [
      [makeLegacyHit('legacy-a', 'approve'), makeLegacyHit('legacy-b', undefined)],
      [makeLegacyHit('legacy-b', undefined), makeLegacyHit('legacy-a', 'approve')],
    ]) {
      const [collapsed] = collapse([serverHit], stored);
      expect(collapsed?.reviewerDecision).toBeUndefined();
    }

    // 3. approve_with_conditions vs unreviewed -> stays unreviewed
    for (const stored of [
      [makeLegacyHit('legacy-a', 'approve_with_conditions'), makeLegacyHit('legacy-b', undefined)],
      [makeLegacyHit('legacy-b', undefined), makeLegacyHit('legacy-a', 'approve_with_conditions')],
    ]) {
      const [collapsed] = collapse([serverHit], stored);
      expect(collapsed?.reviewerDecision).toBeUndefined();
    }

    // 4. approve vs approve_with_conditions -> keeps approve_with_conditions
    for (const stored of [
      [makeLegacyHit('legacy-a', 'approve'), makeLegacyHit('legacy-b', 'approve_with_conditions')],
      [makeLegacyHit('legacy-b', 'approve_with_conditions'), makeLegacyHit('legacy-a', 'approve')],
    ]) {
      const [collapsed] = collapse([serverHit], stored);
      expect(collapsed?.reviewerDecision).toBe('approve_with_conditions');
    }

    // 5. decline vs unreviewed -> keeps decline
    for (const stored of [
      [makeLegacyHit('legacy-a', undefined), makeLegacyHit('legacy-b', 'decline')],
      [makeLegacyHit('legacy-b', 'decline'), makeLegacyHit('legacy-a', undefined)],
    ]) {
      const [collapsed] = collapse([serverHit], stored);
      expect(collapsed?.reviewerDecision).toBe('decline');
    }

    // 6. R936: non-reviewer submitting the approved legacy duplicate's ID (both main loop & trailing loop)
    // still takes pickMoreRestrictiveMatch across all stored duplicates -> stays decline
    for (const stored of [
      [makeLegacyHit('legacy-approve-id', 'approve'), makeLegacyHit('legacy-decline-id', 'decline')],
      [makeLegacyHit('legacy-decline-id', 'decline'), makeLegacyHit('legacy-approve-id', 'approve')],
    ]) {
      const submittedApproveId = makeLegacyHit('legacy-approve-id', 'approve');
      const mainCollapsed = reconcileServerConflictMatches({
        serverMatches: [serverHit],
        existingStoredMatches: stored,
        submittedMatches: [submittedApproveId],
        canReviewConditions: false,
      });
      expect(mainCollapsed).toHaveLength(1);
      expect(mainCollapsed[0]?.reviewerDecision).toBe('decline');

      // Trailing loop (empty serverMatches, non-matching submitted IDs sharing restricted key)
      const trailingCollapsed = reconcileServerConflictMatches({
        serverMatches: [],
        existingStoredMatches: stored,
        submittedMatches: [
          submittedApproveId,
          makeLegacyHit('legacy-decline-id', 'approve'),
        ],
        canReviewConditions: false,
      });
      expect(trailingCollapsed).toHaveLength(1);
      expect(trailingCollapsed[0]?.reviewerDecision).toBe('decline');
    }

    // 7. R936: reviewer approving a collapsed entry whose legacy duplicate was submitted undecided
    // records the reviewer's explicit approval (undecided never overrides explicit decision), while
    // conflicting explicit reviewer decisions still pick the most restrictive explicit decision.
    for (const stored of [
      [makeLegacyHit('legacy-a', 'decline'), makeLegacyHit('legacy-b', undefined)],
      [makeLegacyHit('legacy-b', undefined), makeLegacyHit('legacy-a', 'decline')],
    ]) {
      for (const submitted of [
        [makeLegacyHit('legacy-a', undefined), makeLegacyHit('legacy-b', 'approve')],
        [makeLegacyHit('legacy-b', 'approve'), makeLegacyHit('legacy-a', undefined)],
      ]) {
        const mainReviewed = reconcileServerConflictMatches({
          serverMatches: [serverHit],
          existingStoredMatches: stored,
          submittedMatches: submitted,
          canReviewConditions: true,
          reviewerUserId: 'P-000003',
        });
        expect(mainReviewed).toHaveLength(1);
        expect(mainReviewed[0]?.reviewerDecision).toBe('approve');

        const trailingReviewed = reconcileServerConflictMatches({
          serverMatches: [],
          existingStoredMatches: stored,
          submittedMatches: submitted,
          canReviewConditions: true,
          reviewerUserId: 'P-000003',
        });
        expect(trailingReviewed).toHaveLength(1);
        expect(trailingReviewed[0]?.reviewerDecision).toBe('approve');
      }

      // Conflicting explicit reviewer decisions on the same key -> most restrictive explicit wins
      for (const [expectedDecision, submittedConflict] of [
        [
          'decline',
          [makeLegacyHit('legacy-a', 'approve'), makeLegacyHit('legacy-b', 'decline')],
        ],
        [
          'approve_with_conditions',
          [
            makeLegacyHit('legacy-a', 'approve'),
            makeLegacyHit('legacy-b', 'approve_with_conditions'),
          ],
        ],
      ] as const) {
        const conflictMain = reconcileServerConflictMatches({
          serverMatches: [serverHit],
          existingStoredMatches: stored,
          submittedMatches: [...submittedConflict],
          canReviewConditions: true,
          reviewerUserId: 'P-000003',
        });
        expect(conflictMain).toHaveLength(1);
        expect(conflictMain[0]?.reviewerDecision).toBe(expectedDecision);

        const conflictTrailing = reconcileServerConflictMatches({
          serverMatches: [],
          existingStoredMatches: stored,
          submittedMatches: [...submittedConflict],
          canReviewConditions: true,
          reviewerUserId: 'P-000003',
        });
        expect(conflictTrailing).toHaveLength(1);
        expect(conflictTrailing[0]?.reviewerDecision).toBe(expectedDecision);
      }
    }
  });

  it('task_assignment_refused_for_assignee_barriered_from_linked_client', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const iqRepo = getIntakeQuoteRepository();
    const docRepo = new TenantDocumentRepository();
    const taskRepo = getTaskWorkflowRepository();
    const seed = loadCommittedSeedStore();

    let barrieredPersonId = '';
    let barrieredOrgId = '';
    let barrieredEnqId = '';
    const barrieredQuoteId = 'QTE-R934-BARRIERED';
    const barrieredDocId = 'DOC-R934-BARRIERED';

    await runAsActionActor(
      'P-000003',
      async () => {
        const pRes = await savePersonAction({ firstName: 'R934', surname: 'BarrieredPerson' }, {});
        expect(isActionDenied(pRes)).toBe(false);
        barrieredPersonId = (pRes as { person: Person }).person.id;

        const oRes = await saveOrganisationAction({ legalName: 'R934 Barriered Client Org Ltd' }, {});
        expect(isActionDenied(oRes)).toBe(false);
        barrieredOrgId = (oRes as { organisation: Organisation }).organisation.id;

        const enqRes = await saveEnquiryRecord(
          {
            takenById: 'P-000003',
            channelId: 'enquiry_channel.phone',
            firstName: 'R934',
            lastName: 'BarrieredOrgContact',
            callingOnBehalfOf: 'R934 Barriered Client Org Ltd',
            email: 'r934-enq@example.invalid',
            phone: '029 2018 9340',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R934 Barriered Client Enquiry',
            notes: 'Protected enquiry for R934 assignee check',
            linkedOrganisationId: barrieredOrgId,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003' },
        );
        expect(enqRes.errors).toBeUndefined();
        barrieredEnqId = enqRes.enquiry!.id;

        const quoteTemplate = structuredClone(seed.quotes[0]!);
        await iqRepo.putQuote(ctx3, {
          ...quoteTemplate,
          id: barrieredQuoteId,
          reference: barrieredQuoteId,
          status: 'Sent',
          linkedPersonId: null,
          linkedOrganisationId: barrieredOrgId,
          linkedEnquiryId: null,
          convertedMatterId: null,
        });

        await docRepo.putDocument(ctx3, {
          id: barrieredDocId,
          tenantId: ctx3.tenantId,
          templateId: 'TPL-R934',
          templateVersionId: 'TPLV-R934',
          templateVersionNumber: 1,
          title: 'R934 Client-Cascading Document',
          fileName: 'r934-client-doc.docx',
          documentType: 'letter',
          templateName: 'TPL-R934',
          outputFormat: 'docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 64,
          fileSha256: 'hash-r934-doc',
          storageProvider: 'local-fs',
          storageKey: 'docs/r934-client-doc.docx',
          primaryClientId: barrieredOrgId,
          generatedByUserId: 'P-000003',
          generatedAt: '2026-11-20T10:00:00.000Z',
          isDeleted: false,
        });

        const bRes = await createInformationBarrierAction({
          name: 'R934 Task Assignee Barrier',
          reason: 'Block assigning tasks on client-barriered records to excluded users',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'person', targetId: barrieredPersonId },
            { targetType: 'organisation', targetId: barrieredOrgId },
          ],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
          ],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
    );

    const taskCountBefore = (await taskRepo.listAllTasksUnfiltered<Task>(ctx3)).length;
    const linkCases: Array<{ label: string; linkedRecords: Task['linkedRecords'] }> = [
      { label: 'organisation', linkedRecords: [{ recordType: 'organisation', recordId: barrieredOrgId }] },
      { label: 'person', linkedRecords: [{ recordType: 'person', recordId: barrieredPersonId }] },
      { label: 'enquiry', linkedRecords: [{ recordType: 'enquiry', recordId: barrieredEnqId }] },
      { label: 'quote', linkedRecords: [{ recordType: 'quote', recordId: barrieredQuoteId }] },
      {
        label: 'document',
        linkedRecords: [{ recordType: 'document' as never, recordId: barrieredDocId }],
      },
    ];

    const teamWithNoAllowedMembers = seed.teams.find(
      (tm) =>
        tm.active &&
        !tm.memberIds.includes('P-000001') &&
        !tm.memberIds.includes('P-000003') &&
        !tm.leadIds.includes('P-000001') &&
        !tm.leadIds.includes('P-000003'),
    );
    expect(teamWithNoAllowedMembers).toBeDefined();

    await runAsActionActor(
      'P-000001',
      async () => {
        for (const c of linkCases) {
          // Blocked assignee P-000002 is refused across every linked record type
          const blockedAssignRes = await saveTaskRecord(
            {
              title: `R934 Blocked Assignee ${c.label}`,
              dueAt: '2026-12-20',
              assignedPersonId: 'P-000002',
              assignedPersonIds: ['P-000002'],
              linkedRecords: c.linkedRecords,
            },
            'P-000001',
          );
          expect(isActionDenied(blockedAssignRes)).toBe(true);
          expect(blockedAssignRes.code).toBe('FORBIDDEN');
          expect(blockedAssignRes.error).toMatch(/cannot be assigned/i);

          // Team queue with zero allow-listed active members is also refused
          const blockedTeamRes = await saveTaskRecord(
            {
              title: `R934 Blocked Team ${c.label}`,
              dueAt: '2026-12-20',
              assignedTeamId: teamWithNoAllowedMembers!.id,
              assignedPersonId: null,
              linkedRecords: c.linkedRecords,
            },
            'P-000001',
          );
          expect(isActionDenied(blockedTeamRes)).toBe(true);
          expect(blockedTeamRes.code).toBe('FORBIDDEN');
          expect(blockedTeamRes.error).toMatch(/no permitted members/i);
        }

        const taskCountAfterBlocked = (await taskRepo.listAllTasksUnfiltered<Task>(ctx3)).length;
        expect(taskCountAfterBlocked).toBe(taskCountBefore);

        // Positive control: allow-listed P-000003 succeeds with identical linked payloads,
        // and editing an existing task to reassign to blocked P-000002 is still refused.
        let createdOrgTaskId = '';
        for (const c of linkCases) {
          const allowedAssignRes = await saveTaskRecord(
            {
              title: `R934 Allowed Assignee ${c.label}`,
              dueAt: '2026-12-20',
              assignedPersonId: 'P-000003',
              assignedPersonIds: ['P-000003'],
              linkedRecords: c.linkedRecords,
            },
            'P-000001',
          );
          expect(isActionDenied(allowedAssignRes)).toBe(false);
          expect(allowedAssignRes.task?.id).toBeTruthy();
          if (c.label === 'organisation') {
            createdOrgTaskId = allowedAssignRes.task!.id;
          }
        }

        const reassignDenied = await saveTaskRecord(
          {
            id: createdOrgTaskId,
            title: 'R934 Reassign To Blocked User',
            dueAt: '2026-12-20',
            assignedPersonId: 'P-000002',
            assignedPersonIds: ['P-000002'],
          },
          'P-000001',
        );
        expect(isActionDenied(reassignDenied)).toBe(true);
        expect(reassignDenied.code).toBe('FORBIDDEN');
        expect(reassignDenied.error).toMatch(/cannot be assigned/i);
      },
      { roles: ['partner', 'fee_earner'] },
    );
  });

  it('leaver_handover_moves_barriered_tasks_hidden_and_raises_count_only_review_per_barrier', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const taskRepo = getTaskWorkflowRepository();
    const hrRepo = getHrAndRbacRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const docRepo = new TenantDocumentRepository();

    const leaverId = 'P-000039';
    const recipientId = 'P-000040';
    const leaverPerson = await partyRepo.getPersonById<Person>(ctx3, leaverId);
    expect(leaverPerson).not.toBeNull();
    const [allStaff, teams, rbacCfg] = await Promise.all([
      partyRepo.listAllPeople<Person>(ctx3),
      hrRepo.listAllTeams<import('@/domain/types').Team>(ctx3),
      loadEffectiveTenantRbacConfig(ctx3),
    ]);
    const activeTeamId = teams.find((tm) => tm.active)?.id ?? null;
    const rcHolderIds = allStaff
      .filter((p) => {
        if (!p.isEmployee || p.mergedIntoId) return false;
        const permSet = resolvePersonPermissionSet(p, {
          allPeople: allStaff,
          teams,
          mfaVerified: true,
          config: { ...getActiveTenantConfiguration(), rbac: rbacCfg },
        });
        return permSet.permissions.has('barrier:manage');
      })
      .map((p) => p.id);
    expect(rcHolderIds.length).toBeGreaterThan(0);

    let visPersonId = '';
    let barPersonId = '';
    const barDocId = 'DOC-R937-LEAVER';
    const noEligibleDocId = 'DOC-R937-NOELIGIBLE';
    let clientOwnedMatterId = '';
    let staffNoBarrierMatterId = '';
    let clientBarrierId = '';
    let docBarrierId = '';
    let openPermittedTaskId = '';
    let clientMatterTaskId = '';
    let docBarrieredTaskId = '';
    let staffNoBarrierTaskId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const vp = await savePersonAction({ firstName: 'R937', surname: 'VisibleClient' }, {});
        visPersonId = (vp as { person: Person }).person.id;
        const bp = await savePersonAction({ firstName: 'R937', surname: 'SecretPersonClient' }, {});
        barPersonId = (bp as { person: Person }).person.id;

        // Matter linked to barPersonId owned by P-000001 (leaver does NOT own this matter!)
        const template = cloneSeedMatterTemplate();
        const seedMatterFieldValues = structuredClone(
          createSeedStore().matters[0]!.fieldValues,
        );
        const clientMatterRes = await saveMatterRecord(
          {
            ...template,
            fieldValues: structuredClone(seedMatterFieldValues),
            engagementLetterStatus: 'Drafting',
            title: 'R937 Partner Owned Client Barriered Matter',
            clientId: barPersonId,
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(clientMatterRes.errors).toBeUndefined();
        clientOwnedMatterId = clientMatterRes.matter!.id;

        // Staff matter WITHOUT any barrier (leaver owns it directly)
        const staffMatterRes = await saveMatterRecord(
          {
            ...template,
            fieldValues: structuredClone(seedMatterFieldValues),
            engagementLetterStatus: 'Drafting',
            title: 'R937 Staff Handover Matter Without Barrier',
            clientId: visPersonId,
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: leaverId,
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(staffMatterRes.errors).toBeUndefined();
        staffNoBarrierMatterId = staffMatterRes.matter!.id;
        await matterRepo.putMatter(
          ctx3,
          {
            ...staffMatterRes.matter!,
            isStaffMatter: true,
            hasEthicalWall: false,
            restrictedAccessUserIds: ['P-000001', leaverId],
          },
          { expectedRowVersion: staffMatterRes.matter!.rowVersion ?? 1 },
        );

        await docRepo.putDocument(ctx3, {
          id: barDocId,
          tenantId: ctx3.tenantId,
          templateId: 'TPL-R937',
          templateVersionId: 'TPLV-R937',
          templateVersionNumber: 1,
          title: 'R937 Top Secret Generated Advice',
          fileName: 'r937-secret.docx',
          documentType: 'letter',
          templateName: 'TPL-R937',
          outputFormat: 'docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 64,
          fileSha256: 'hash-r937-doc',
          storageProvider: 'local-fs',
          storageKey: 'docs/r937-secret.docx',
          generatedByUserId: 'P-000003',
          generatedAt: '2026-12-01T10:00:00.000Z',
          isDeleted: false,
        });

        // Create all tasks BEFORE activating barriers
        const tOk = await saveTaskRecord(
          {
            title: 'R937 Unbarriered Leaver Task',
            dueAt: '2026-12-20',
            assignedPersonId: leaverId,
            assignedPersonIds: [leaverId],
            assignedTeamId: activeTeamId,
            linkedRecords: [{ recordType: 'person', recordId: visPersonId }],
          },
          'P-000003',
        );
        openPermittedTaskId = tOk.task!.id;

        const tClientMatter = await saveTaskRecord(
          {
            title: 'R937 Secret Client Task On Partner Matter',
            dueAt: '2026-12-20',
            assignedPersonId: leaverId,
            assignedPersonIds: [leaverId, 'P-000001'],
            assignedTeamId: activeTeamId,
            linkedRecords: [{ recordType: 'matter', recordId: clientOwnedMatterId }],
          },
          'P-000003',
        );
        clientMatterTaskId = tClientMatter.task!.id;

        const tDoc = await saveTaskRecord(
          {
            title: 'R937 Secret Document Task',
            dueAt: '2026-12-20',
            assignedPersonId: leaverId,
            assignedPersonIds: [leaverId],
            assignedTeamId: activeTeamId,
            linkedRecords: [{ recordType: 'document' as never, recordId: barDocId }],
          },
          'P-000003',
        );
        docBarrieredTaskId = tDoc.task!.id;

        const tStaff = await saveTaskRecord(
          {
            title: 'R937 Staff No Barrier Task',
            dueAt: '2026-12-20',
            assignedPersonId: leaverId,
            assignedPersonIds: [leaverId],
            assignedTeamId: activeTeamId,
            linkedRecords: [{ recordType: 'matter', recordId: staffNoBarrierMatterId }],
          },
          'P-000003',
        );
        staffNoBarrierTaskId = tStaff.task!.id;

        const bPerson = await createInformationBarrierAction({
          name: 'R937 Client Person Barrier',
          reason: 'Block recipient from client person',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: barPersonId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
          ],
        });
        expect((bPerson as { ok: boolean }).ok).toBe(true);
        clientBarrierId = (bPerson as { barrier: { id: string } }).barrier.id;

        const bDoc = await createInformationBarrierAction({
          name: 'R937 Generated Doc Barrier',
          reason: 'Block recipient from generated doc',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'document', targetId: barDocId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
          ],
        });
        expect((bDoc as { ok: boolean }).ok).toBe(true);
        docBarrierId = (bDoc as { barrier: { id: string } }).barrier.id;
      },
      { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
    );

    await partyRepo.putPerson(ctx3, {
      ...leaverPerson!,
      activeEmployee: false,
      employment: {
        ...leaverPerson!.employment,
        status: 'Leaver',
      },
    });

    await runAsActionActor(
      'P-000004',
      async () => {
        const firstRun = await reassignLeaverOwnedRecords(leaverId, recipientId, 'P-000004');
        expect(firstRun.errors).toBeUndefined();
        // R1135: unassignedBarrierReviewCount is omitted from reply; review tasks are verified below.
        expect((firstRun as unknown as Record<string, unknown>).unassignedBarrierReviewCount).toBeUndefined();

        // Case 1 & 2: client-barriered task (on matter leaver did NOT own) & doc-barriered task MOVE to recipient,
        // keep team queue unchanged, stay HIDDEN from recipient, and never widen barrier allow-lists.
        const clientBarAfter = await barrierRepo.getBarrierById(ctx3, clientBarrierId);
        const docBarAfter = await barrierRepo.getBarrierById(ctx3, docBarrierId);
        expect(clientBarAfter?.principals.some((p) => p.personId === recipientId)).toBe(false);
        expect(docBarAfter?.principals.some((p) => p.personId === recipientId)).toBe(false);

        const clientTaskRaw = await taskRepo.getTaskById<Task>(ctx3, clientMatterTaskId, {
          includeRestricted: true,
        });
        expect(clientTaskRaw?.assignedPersonId).toBe(recipientId);
        expect(clientTaskRaw?.assignedPersonIds).toEqual([recipientId, 'P-000001']);
        expect(clientTaskRaw?.assignedTeamId).toBe(activeTeamId);

        const docTaskRaw = await taskRepo.getTaskById<Task>(ctx3, docBarrieredTaskId, {
          includeRestricted: true,
        });
        expect(docTaskRaw?.assignedPersonId).toBe(recipientId);
        expect(docTaskRaw?.assignedPersonIds).toEqual([recipientId]);
        expect(docTaskRaw?.assignedTeamId).toBe(activeTeamId);

        const recipientVisibleTasks = await taskRepo.listVisibleTasks<Task>(ctx3, recipientId);
        const recipientVisibleIds = new Set(recipientVisibleTasks.map((t) => t.id));
        expect(recipientVisibleIds.has(clientMatterTaskId)).toBe(false);
        expect(recipientVisibleIds.has(docBarrieredTaskId)).toBe(false);

        // Case 3: unbarriered task moves and IS visible
        const okRaw = await taskRepo.getTaskById<Task>(ctx3, openPermittedTaskId, {
          includeRestricted: true,
        });
        expect(okRaw?.assignedPersonId).toBe(recipientId);
        expect(recipientVisibleIds.has(openPermittedTaskId)).toBe(true);

        // Case 4: staff-matter task without barrier keeps normal handover and IS visible, with no review
        const staffMatterAfter = await matterRepo.getMatterById<Matter>(ctx3, staffNoBarrierMatterId, {
          viewerId: recipientId,
        });
        expect(staffMatterAfter).not.toBeNull();
        expect(staffMatterAfter?.restrictedAccessUserIds).toContain(recipientId);
        expect(staffMatterAfter?.restrictedAccessUserIds).not.toContain(leaverId);
        const staffTaskRaw = await taskRepo.getTaskById<Task>(ctx3, staffNoBarrierTaskId, {
          includeRestricted: true,
        });
        expect(staffTaskRaw?.assignedPersonId).toBe(recipientId);
        expect(recipientVisibleIds.has(staffNoBarrierTaskId)).toBe(true);

        // Count-only R&C review tasks raised: 1 for clientBarrierId, 1 for docBarrierId, ZERO for unbarriered / staff
        const allReviewsAfterFirst = (
          await taskRepo.listVisibleTasks<Task>(ctx3, 'P-000003', { includeRestricted: true })
        ).filter((t) => t.autoTrigger === 'barrier_leaver_reassignment');
        expect(allReviewsAfterFirst).toHaveLength(2);

        const clientReview = allReviewsAfterFirst.find(
          (t) =>
            t.idempotencyKey ===
            `barrier-leaver-reassignment:${clientBarrierId}:${leaverId}:${recipientId}`,
        );
        const docReview = allReviewsAfterFirst.find(
          (t) =>
            t.idempotencyKey ===
            `barrier-leaver-reassignment:${docBarrierId}:${leaverId}:${recipientId}`,
        );
        expect(clientReview).toBeDefined();
        expect(docReview).toBeDefined();
        expect(clientReview!.description).toContain('1 open task');
        expect(docReview!.description).toContain('1 open task');
        for (const rt of [clientReview!, docReview!]) {
          expect(rt.title).not.toContain('SecretPersonClient');
          expect(rt.title).not.toContain('R937 Partner Owned');
          expect(rt.title).not.toContain('Top Secret Generated Advice');
          expect(rt.description).not.toContain('SecretPersonClient');
          expect(rt.description).not.toContain('R937 Partner Owned');
          expect(rt.description).not.toContain('Top Secret Generated Advice');
          expect(rt.description).not.toContain('Staff Handover');
          expect(rt.description).not.toContain(clientOwnedMatterId);
          expect(rt.description).not.toContain(barPersonId);
          expect(rt.description).not.toContain(barDocId);
        }

        // Case 5: second run creates zero duplicate review tasks
        const secondRun = await reassignLeaverOwnedRecords(leaverId, recipientId, 'P-000004');
        expect(secondRun.errors).toBeUndefined();
        const allReviewsAfterSecond = (
          await taskRepo.listVisibleTasks<Task>(ctx3, 'P-000003', { includeRestricted: true })
        ).filter((t) => t.autoTrigger === 'barrier_leaver_reassignment');
        expect(allReviewsAfterSecond).toHaveLength(2);

        // Case 5b (R941): a second leaver handed to the same colleague under the same barrier
        // raises a new review task, and re-running that second handover creates no duplicate
        const secondLeaverId = 'P-R941-LEAVER2';
        await partyRepo.putPerson(ctx3, {
          ...structuredClone(leaverPerson!),
          id: secondLeaverId,
          firstName: 'R941',
          surname: 'SecondLeaver',
          activeEmployee: false,
          employment: {
            ...structuredClone(leaverPerson!.employment),
            status: 'Leaver',
          },
          entraObjectId: undefined,
          emails: [],
        });
        const secondLeaverTaskId = await taskRepo.allocateNextTaskId(ctx3);
        await taskRepo.putTask(ctx3, {
          id: secondLeaverTaskId,
          reference: secondLeaverTaskId,
          title: 'R941 Second Leaver Client-Barriered Task',
          description: '',
          taskTypeId: 'task_type.general',
          priorityId: 'task_priority.normal',
          dueAt: '2026-12-20',
          assignedTeamId: null,
          assignedPersonId: secondLeaverId,
          assignedPersonIds: [secondLeaverId],
          status: 'To do',
          linkedRecords: [{ recordType: 'matter', recordId: clientOwnedMatterId }],
          createdById: 'P-000003',
          createdAt: '2026-12-01T10:04:00.000Z',
          updatedById: 'P-000003',
          updatedAt: '2026-12-01T10:04:00.000Z',
          completedById: null,
          completedAt: null,
          comments: [],
          autoTrigger: null,
        });

        const secondLeaverFirstRun = await reassignLeaverOwnedRecords(
          secondLeaverId,
          recipientId,
          'P-000004',
        );
        expect(secondLeaverFirstRun.errors).toBeUndefined();
        const secondLeaverTaskAfter = await taskRepo.getTaskById<Task>(
          ctx3,
          secondLeaverTaskId,
          { includeRestricted: true },
        );
        expect(secondLeaverTaskAfter?.assignedPersonId).toBe(recipientId);
        const recipientVisibleAfterSecondLeaver = new Set(
          (await taskRepo.listVisibleTasks<Task>(ctx3, recipientId)).map((t) => t.id),
        );
        expect(recipientVisibleAfterSecondLeaver.has(secondLeaverTaskId)).toBe(false);

        const allReviewsAfterSecondLeaver = (
          await taskRepo.listVisibleTasks<Task>(ctx3, 'P-000003', { includeRestricted: true })
        ).filter((t) => t.autoTrigger === 'barrier_leaver_reassignment');
        expect(allReviewsAfterSecondLeaver).toHaveLength(3);
        const secondLeaverReview = allReviewsAfterSecondLeaver.find(
          (t) =>
            t.idempotencyKey ===
            `barrier-leaver-reassignment:${clientBarrierId}:${secondLeaverId}:${recipientId}`,
        );
        expect(secondLeaverReview).toBeDefined();
        expect(secondLeaverReview!.description).toContain('1 open task');

        const secondLeaverRepeatRun = await reassignLeaverOwnedRecords(
          secondLeaverId,
          recipientId,
          'P-000004',
        );
        expect(secondLeaverRepeatRun.errors).toBeUndefined();
        const allReviewsAfterSecondLeaverRepeat = (
          await taskRepo.listVisibleTasks<Task>(ctx3, 'P-000003', { includeRestricted: true })
        ).filter((t) => t.autoTrigger === 'barrier_leaver_reassignment');
        expect(allReviewsAfterSecondLeaverRepeat).toHaveLength(3);

        // Case 6: No eligible R&C reviewer -> alert goes to barrier:manage holders first (/barriers)
        await docRepo.putDocument(ctx3, {
          id: noEligibleDocId,
          tenantId: ctx3.tenantId,
          templateId: 'TPL-R937',
          templateVersionId: 'TPLV-R937',
          templateVersionNumber: 1,
          title: 'R937 Unassigned Review Secret Doc',
          fileName: 'r937-unassigned.docx',
          documentType: 'letter',
          templateName: 'TPL-R937',
          outputFormat: 'docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 64,
          fileSha256: 'hash-r937-unassigned',
          storageProvider: 'local-fs',
          storageKey: 'docs/r937-unassigned.docx',
          generatedByUserId: 'P-000003',
          generatedAt: '2026-12-01T10:05:00.000Z',
          isDeleted: false,
        });
        const allDeniedBarrier = await barrierRepo.withTenantTransaction(ctx3, (tx) =>
          barrierRepo.createBarrierInTx(tx, ctx3, {
            name: 'R937 All RC Denied Barrier',
            reason: 'Deny all active barrier managers to exercise alert precedence',
            sourceKind: 'manual',
            approvedByPersonId: 'P-000003',
            createdByPersonId: 'P-000003',
            targets: [{ targetType: 'document', targetId: noEligibleDocId }],
            principals: rcHolderIds.map((personId) => ({
              personId,
              effect: 'deny' as const,
            })),
          }),
        );
        const deniedTaskId = await taskRepo.allocateNextTaskId(ctx3);
        await taskRepo.putTask(ctx3, {
          id: deniedTaskId,
          reference: deniedTaskId,
          title: 'R937 All Denied Task Title',
          description: '',
          taskTypeId: 'task_type.general',
          priorityId: 'task_priority.normal',
          dueAt: '2026-12-20',
          assignedTeamId: null,
          assignedPersonId: leaverId,
          assignedPersonIds: [leaverId],
          status: 'To do',
          linkedRecords: [{ recordType: 'document' as never, recordId: noEligibleDocId }],
          createdById: 'P-000003',
          createdAt: '2026-12-01T10:06:00.000Z',
          updatedById: 'P-000003',
          updatedAt: '2026-12-01T10:06:00.000Z',
          completedById: null,
          completedAt: null,
          comments: [],
          autoTrigger: null,
        });

        const thirdRun = await reassignLeaverOwnedRecords(leaverId, recipientId, 'P-000004');
        expect(thirdRun.errors).toBeUndefined();
        // R1135: unassignedBarrierReviewCount is omitted from reply; admin notification verified below.
        expect((thirdRun as unknown as Record<string, unknown>).unassignedBarrierReviewCount).toBeUndefined();

        const rcAlertNotif = (
          await taskRepo.listNotificationsForUser(ctx3, rcHolderIds[0]!)
        ).find((n) => n.recordId === 'ADMIN-BARRIER-REVIEW');
        expect(rcAlertNotif).toBeDefined();
        expect(rcAlertNotif!.href).toBe('/barriers');
        expect(rcAlertNotif!.detail).toBe(
          '1 reassigned record needs an information barrier review, but no eligible Risk & Compliance reviewer was available.',
        );
        expect(rcAlertNotif!.detail).not.toContain('R937 Unassigned Review Secret Doc');
        expect(rcAlertNotif!.detail).not.toContain('R937 All Denied Task Title');
        expect(rcAlertNotif!.detail).not.toContain(allDeniedBarrier.id);
        expect(rcAlertNotif!.detail).not.toContain(noEligibleDocId);

        const adminAlertBeforeFallback = (
          await taskRepo.listNotificationsForUser(ctx3, 'P-000001')
        ).find((n) => n.recordId === 'ADMIN-BARRIER-REVIEW');
        expect(adminAlertBeforeFallback).toBeUndefined();

        // Fallback check: when ZERO active barrier:manage holders exist, alert falls back to admin:access (/admin)
        const adminOnlyPeople = allStaff.filter((p) => !rcHolderIds.includes(p.id));
        expect(adminOnlyPeople.some((p) => p.id === 'P-000001')).toBe(true);
        await notifyUnassignedLeaverBarrierReviews({
          ctx: ctx3,
          people: adminOnlyPeople,
          teams,
          rbacConfig: rbacCfg,
          tenantConfig: getActiveTenantConfiguration(),
          unassignedCount: 1,
          affectedRecordCount: 2,
          byId: 'P-000004',
          nowIso: '2026-12-01T10:07:00.000Z',
        });
        const adminAlertFallback = (
          await taskRepo.listNotificationsForUser(ctx3, 'P-000001')
        ).find((n) => n.recordId === 'ADMIN-BARRIER-REVIEW');
        expect(adminAlertFallback).toBeDefined();
        expect(adminAlertFallback!.href).toBe('/admin');
        expect(adminAlertFallback!.detail).toBe(
          '2 reassigned records need an information barrier review, but no eligible Risk & Compliance reviewer was available.',
        );
      },
      { roles: ['admin', 'partner'], mfaVerified: true },
    );
  });

  it('R935: conflict_check_review and work_type_auto tasks enforce client barriers and clear blocked team queues', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const taskRepo = getTaskWorkflowRepository();
    const matterRepo = getMatterRepository();
    const seed = loadCommittedSeedStore();

    let blockedOrgId = '';
    let allowedOrgId = '';

    await runAsActionActor(
      'P-000001',
      async () => {
        const bo = await saveOrganisationAction({ legalName: 'R935 Conflict Blocked Org Ltd' }, {});
        blockedOrgId = (bo as { organisation: Organisation }).organisation.id;
        const ao = await saveOrganisationAction({ legalName: 'R935 Conflict Allowed Org Ltd' }, {});
        allowedOrgId = (ao as { organisation: Organisation }).organisation.id;
      },
      { roles: ['partner', 'fee_earner'], mfaVerified: true },
    );

    await runAsActionActor(
      'P-000003',
      async () => {
        // Barrier 1: blocks TM-000009 (Risk team & P-000003) and blocks P-000002; allows ONLY P-000001
        const b1 = await createInformationBarrierAction({
          name: 'R935 Conflict & AutoTask Blocked Barrier',
          reason: 'Blocks risk team and fee earner on blockedOrgId',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: blockedOrgId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        });
        expect((b1 as { ok: boolean }).ok).toBe(true);

        // Barrier 2: allows P-000003 (Risk & Compliance) and P-000001 on allowedOrgId
        const b2 = await createInformationBarrierAction({
          name: 'R935 Conflict Allowed Barrier',
          reason: 'Allows R&C reviewer on allowedOrgId',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: allowedOrgId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
          ],
        });
        expect((b2 as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await runAsActionActor(
      'P-000001',
      async () => {
        const tmpl = cloneSeedMatterTemplate();
        const seedMatterFieldValues = structuredClone(
          createSeedStore().matters[0]!.fieldValues,
        );
        // Blocked matter: saveMode submit_referred -> conflict_check_review task leaves assignee & team null + neutral title
        const referredBlockedRes = await saveMatterRecord(
          {
            ...tmpl,
            fieldValues: structuredClone(seedMatterFieldValues),
            engagementLetterStatus: 'Drafting',
            title: 'R935 Referred Blocked Matter',
            clientId: blockedOrgId,
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000001',
            teamMemberIds: ['P-000001'],
          },
          { byId: 'P-000001', saveMode: 'submit_referred' },
        );
        expect(referredBlockedRes.errors).toBeUndefined();
        const blockedMatterId = referredBlockedRes.matter!.id;
        const blockedReviewTask = (
          await taskRepo.listTasksLinkedToRecord<Task>(ctx3, 'matter', blockedMatterId)
        ).find((t) => t.autoTrigger === 'conflict_check_review');
        expect(blockedReviewTask).toBeDefined();
        expect(blockedReviewTask?.assignedPersonId).toBeNull();
        // P-000001 is on TM-000009 and allowed on blockedOrgId -> team queue remains TM-000009 while R&C assignee stays null
        expect(blockedReviewTask?.assignedTeamId).toBe('TM-000009');
        expect(blockedReviewTask?.title).toBe(`Conflict review required: ${blockedMatterId}`);

        // Second blocked org allowing ONLY P-000005 (not in TM-000009) -> clears BOTH assignee AND TM-000009 team queue
        let noRiskTeamOrgId = '';
        await runAsActionActor(
          'P-000005',
          async () => {
            const o = await saveOrganisationAction({ legalName: 'R935 Zero Risk Member Org Ltd' }, {});
            noRiskTeamOrgId = (o as { organisation: Organisation }).organisation.id;
          },
          { roles: ['partner', 'fee_earner'], mfaVerified: true },
        );
        await runAsActionActor(
          'P-000003',
          async () => {
            const b = await createInformationBarrierAction({
              name: 'R935 Conflict Zero Team Member Barrier',
              reason: 'Excludes every TM-000009 member',
              approvedByPersonId: 'P-000038',
              targets: [{ targetType: 'organisation', targetId: noRiskTeamOrgId }],
              principals: [{ personId: 'P-000005', effect: 'allow' }],
            });
            expect((b as { ok: boolean }).ok).toBe(true);
          },
          { roles: ['risk_compliance', 'partner'], mfaVerified: true },
        );
        await runAsActionActor(
          'P-000005',
          async () => {
            const zeroTeamReferred = await saveMatterRecord(
              {
                ...tmpl,
                fieldValues: structuredClone(seedMatterFieldValues),
                engagementLetterStatus: 'Drafting',
                title: 'R935 Zero Risk Team Matter',
                clientId: noRiskTeamOrgId,
                responsiblePartnerId: 'P-000005',
                supervisingPartnerId: 'P-000005',
                leadFeeEarnerId: 'P-000005',
                teamMemberIds: ['P-000005'],
              },
              { byId: 'P-000005', saveMode: 'submit_referred' },
            );
            expect(zeroTeamReferred.errors).toBeUndefined();
            const ztTask = (
              await taskRepo.listTasksLinkedToRecord<Task>(
                ctx3,
                'matter',
                zeroTeamReferred.matter!.id,
              )
            ).find((t) => t.autoTrigger === 'conflict_check_review');
            expect(ztTask).toBeDefined();
            expect(ztTask?.assignedPersonId).toBeNull();
            expect(ztTask?.assignedTeamId).toBeNull();
            expect(ztTask?.title).toBe(
              `Conflict review required: ${zeroTeamReferred.matter!.id}`,
            );
          },
          { roles: ['partner', 'fee_earner'], mfaVerified: true },
        );

        // Permitted matter: conflict_check_review keeps P-000003 & TM-000009
        const referredAllowedRes = await saveMatterRecord(
          {
            ...tmpl,
            fieldValues: structuredClone(seedMatterFieldValues),
            engagementLetterStatus: 'Drafting',
            title: 'R935 Referred Allowed Matter',
            clientId: allowedOrgId,
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000001',
            teamMemberIds: ['P-000001'],
          },
          { byId: 'P-000001', saveMode: 'submit_referred' },
        );
        expect(referredAllowedRes.errors).toBeUndefined();
        const allowedReviewTask = (
          await taskRepo.listTasksLinkedToRecord<Task>(
            ctx3,
            'matter',
            referredAllowedRes.matter!.id,
          )
        ).find((t) => t.autoTrigger === 'conflict_check_review');
        expect(allowedReviewTask?.assignedPersonId).toBe('P-000003');
        expect(allowedReviewTask?.assignedTeamId).toBe('TM-000009');

        // Work-type auto tasks: team with zero allowed members + blocked candidates -> unassigned & team cleared
        const zeroAllowedTeam = seed.teams.find(
          (tm) => tm.active && !tm.memberIds.includes('P-000001') && !tm.leadIds.includes('P-000001'),
        )!;
        expect(zeroAllowedTeam).toBeDefined();
        const blockedAutoMatterId = 'M-R935-AUTO-BLK';
        const blockedAutoMatter = makeMinimalMatter({
          id: blockedAutoMatterId,
          matterNumber: 'R935-AUTO-1',
          title: 'R935 AutoTask Blocked Matter',
          clientId: noRiskTeamOrgId,
          responsiblePartnerId: 'P-000002',
          supervisingPartnerId: 'P-000002',
          leadFeeEarnerId: 'P-000002',
        });
        blockedAutoMatter.owningTeamId = zeroAllowedTeam.id;
        await matterRepo.putMatter(ctx3, blockedAutoMatter, { expectedRowVersion: null });

        const allowedAutoMatterId = 'M-R935-AUTO-OK';
        const allowedAutoMatter = makeMinimalMatter({
          id: allowedAutoMatterId,
          matterNumber: 'R935-AUTO-2',
          title: 'R935 AutoTask Allowed Matter',
          clientId: allowedOrgId,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000001',
        });
        await matterRepo.putMatter(ctx3, allowedAutoMatter, { expectedRowVersion: null });

        const baseWtCfg = getActiveTenantConfiguration().workTypes!;
        const sampleWtTpl = baseWtCfg.defaults.autoTaskTemplates[0] ?? {
          id: 'wt-tpl-r935',
          title: 'R935 Opening Checklist',
          trigger: 'matter_open' as const,
          dueWorkingDaysOffset: 3,
          priorityId: 'task_priority.normal' as const,
          ownerRoleKey: 'fee_earner' as const,
        };
        const syntheticWorkTypesCfg = {
          defaults: {
            ...baseWtCfg.defaults,
            autoTaskTemplates: [
              {
                ...sampleWtTpl,
                id: 'wt-tpl-r935',
                title: 'R935 Opening Checklist',
                trigger: 'matter_open' as const,
              },
            ],
          },
          items: [],
        };
        const workingHoursCfg = {
          workDayStart: '09:00',
          workDayEnd: '17:30',
          workingDays: [1, 2, 3, 4, 5],
          emergencyHours: 2,
          bankHolidays: [],
        };

        const blockedAutoRes = await instantiateWorkTypeAutoTasksInTx({
          ctx: ctx3,
          matter: blockedAutoMatter,
          people: seed.people.filter((p) => p.id !== 'P-000005'),
          teams: seed.teams,
          existingTasks: [],
          workTypesConfig: syntheticWorkTypesCfg,
          values: seed.values,
          workingHoursConfig: workingHoursCfg,
          trigger: 'matter_open',
          byId: 'P-000001',
          nowIso: '2026-12-01T09:00:00.000Z',
          taskRepo: {
            allocateNextTaskId: () => taskRepo.allocateNextTaskId(ctx3),
            putTask: (c, t) => taskRepo.putTask(c, t),
          },
          writeAuditFn: () => {},
          pushNotificationFn: async () => null,
        });
        expect(blockedAutoRes.createdTasks).toHaveLength(1);
        expect(blockedAutoRes.createdTasks[0]!.assignedPersonId).toBeNull();
        expect(blockedAutoRes.createdTasks[0]!.assignedTeamId).toBeNull();

        const allowedAutoRes = await instantiateWorkTypeAutoTasksInTx({
          ctx: ctx3,
          matter: allowedAutoMatter,
          people: seed.people,
          teams: seed.teams,
          existingTasks: [],
          workTypesConfig: syntheticWorkTypesCfg,
          values: seed.values,
          workingHoursConfig: workingHoursCfg,
          trigger: 'matter_open',
          byId: 'P-000001',
          nowIso: '2026-12-01T09:00:00.000Z',
          taskRepo: {
            allocateNextTaskId: () => taskRepo.allocateNextTaskId(ctx3),
            putTask: (c, t) => taskRepo.putTask(c, t),
          },
          writeAuditFn: () => {},
          pushNotificationFn: async () => null,
        });
        expect(allowedAutoRes.createdTasks).toHaveLength(1);
        expect(allowedAutoRes.createdTasks[0]!.assignedPersonId).toBe('P-000001');
      },
      { roles: ['partner', 'fee_earner'], mfaVerified: true },
    );
  });

  it('R935: enquiry auto-tasks, enquiry reassignment, non-engagement closing, and enquiry conversion enforce client barriers', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx1 = testTenantCtx('P-000001');
    const taskRepo = getTaskWorkflowRepository();
    const keyDateRepo = getKeyDateRepository();
    const seed = loadCommittedSeedStore();

    let barOrgId = '';
    await runAsActionActor(
      'P-000001',
      async () => {
        const bo = await saveOrganisationAction({ legalName: 'R935 Enquiry Shielded Org Ltd' }, {});
        barOrgId = (bo as { organisation: Organisation }).organisation.id;
      },
      { roles: ['partner', 'fee_earner'], mfaVerified: true },
    );
    await runAsActionActor(
      'P-000003',
      async () => {
        // Barrier allows P-000001 only; blocks P-000002 & P-000008 and teams without P-000001
        const b = await createInformationBarrierAction({
          name: 'R935 Enquiry Client Wall',
          reason: 'Block non-allowed assignees from enquiry automatic tasks',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: barOrgId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        });
        expect((b as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const zeroAllowedTeam = seed.teams.find(
      (tm) => tm.active && !tm.memberIds.includes('P-000001') && !tm.leadIds.includes('P-000001'),
    )!;
    expect(zeroAllowedTeam).toBeDefined();

    await runAsActionActor(
      'P-000001',
      async () => {
        // 1. saveEnquiryRecord -> automatic enquiry_contact task clears blocked assignee & blocked team
        const e1Res = await saveEnquiryRecord(
          {
            takenById: 'P-000001',
            channelId: 'enquiry_channel.phone',
            firstName: 'R935',
            lastName: 'ContactBlocked',
            callingOnBehalfOf: 'R935 Enquiry Shielded Org Ltd',
            email: 'r935-e1@example.invalid',
            phone: '029 2018 9351',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R935 Barriered Contact Task Check',
            notes: 'Verify blocked assignee on enquiry_contact',
            linkedOrganisationId: barOrgId,
            assignedToId: 'P-000002',
            assignedTeamId: zeroAllowedTeam.id,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000001' },
        );
        expect(e1Res.errors).toBeUndefined();
        const enq1Id = e1Res.enquiry!.id;
        const contactTask1 = (
          await taskRepo.listTasksLinkedToRecord<Task>(ctx1, 'enquiry', enq1Id)
        ).find((t) => t.autoTrigger === 'enquiry_contact');
        expect(contactTask1).toBeDefined();
        expect(contactTask1?.assignedPersonId).toBeNull();
        expect(contactTask1?.assignedTeamId).toBeNull();

        // 2. assignEnquiryRecord -> assigning to blocked P-000002 + zeroAllowedTeam keeps contact task unassigned;
        // positive control assigning to allow-listed P-000001 moves the open contact task to P-000001
        await assignEnquiryRecord(enq1Id, 'P-000002', zeroAllowedTeam.id, 'P-000001');
        const afterBlockedAssign = await taskRepo.getTaskById<Task>(ctx1, contactTask1!.id, {
          includeRestricted: true,
        });
        expect(afterBlockedAssign?.assignedPersonId).toBeNull();
        expect(afterBlockedAssign?.assignedTeamId).toBeNull();

        await assignEnquiryRecord(enq1Id, 'P-000001', null, 'P-000001');
        const afterAllowedAssign = await taskRepo.getTaskById<Task>(ctx1, contactTask1!.id, {
          includeRestricted: true,
        });
        expect(afterAllowedAssign?.assignedPersonId).toBe('P-000001');

        // 3. closeEnquiryRecord -> non_engagement_letter clears blocked prior assignee & team
        const eCloseRes = await saveEnquiryRecord(
          {
            takenById: 'P-000001',
            channelId: 'enquiry_channel.phone',
            firstName: 'R935',
            lastName: 'NonEngagement',
            callingOnBehalfOf: 'R935 Enquiry Shielded Org Ltd',
            email: 'r935-eclose@example.invalid',
            phone: '029 2018 9352',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R935 Non-Engagement Task Check',
            notes: 'Closing enquiry on barriered org',
            linkedOrganisationId: barOrgId,
            assignedToId: 'P-000002',
            assignedTeamId: zeroAllowedTeam.id,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000001' },
        );
        const declineReasonId = seed.values.find(
          (v) =>
            v.listKey === 'enquiry_close_reason' &&
            v.active &&
            v.systemKey !== 'went_elsewhere' &&
            v.systemKey !== 'no_response',
        )?.id;
        expect(declineReasonId).toBeTruthy();
        const closedRes = await closeEnquiryRecord(
          eCloseRes.enquiry!.id,
          {
            targetStatus: 'Declined',
            closeReasonId: declineReasonId!,
            closeNotes: 'Capacity declined',
          },
          'P-000001',
        );
        expect(closedRes.nonEngagementTask).toBeTruthy();
        expect(closedRes.nonEngagementTask?.assignedPersonId).toBeNull();
        expect(closedRes.nonEngagementTask?.assignedTeamId).toBeNull();

        // 4. finalizeEnquiryConversionToMatter -> carried key-date reminder & complete_matter_opening respect barrier
        const eConvRes = await saveEnquiryRecord(
          {
            takenById: 'P-000001',
            channelId: 'enquiry_channel.phone',
            firstName: 'R935',
            lastName: 'ConvertBarrier',
            callingOnBehalfOf: 'R935 Enquiry Shielded Org Ltd',
            email: 'r935-econv@example.invalid',
            phone: '029 2018 9353',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R935 Conversion Check',
            notes: 'Converting barriered enquiry',
            linkedOrganisationId: barOrgId,
            assignedToId: 'P-000002',
            assignedTeamId: zeroAllowedTeam.id,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000001' },
        );
        const convEnqId = eConvRes.enquiry!.id;

        // Add confirmed enquiry key date (>90 days out so createOrPropose does not emit a duplicate reminder)
        // and attach a pre-conversion reminder task assigned to blocked P-000002
        const enqKdRes = await createOrProposeKeyDateRecord(
          {
            enquiryId: convEnqId,
            keyDateTypeId: 'limitation',
            title: 'R935 Carried Enquiry Key Date',
            dueDate: '2027-06-15',
            teamId: zeroAllowedTeam.id,
            responsiblePersonIds: ['P-000002'],
          },
          'P-000001',
        );
        expect(enqKdRes.ok).toBe(true);
        const enqKd = await keyDateRepo.getKeyDateById(ctx1, enqKdRes.keyDate!.id, 'P-000001');
        expect(enqKd).not.toBeNull();
        const preCreatedEnqKdTasks = await taskRepo.listTasksByIdsOrIdempotencyKeys<Task>(ctx1, {
          keyDateIds: [enqKd!.id],
        });
        expect(preCreatedEnqKdTasks.length).toBe(1);
        expect(preCreatedEnqKdTasks[0]!.assignedPersonId).toBeNull();
        expect(preCreatedEnqKdTasks[0]!.assignedPersonIds ?? []).toEqual([]);
        expect(preCreatedEnqKdTasks[0]!.assignedTeamId).toBeNull();
        // Overwrite the pre-existing enquiry key-date reminder task with stale pre-barrier assignees
        // to prove carryEnquiryKeyDatesToMatter + finalizeEnquiryConversionToMatter sanitisation.
        const carriedPreTaskId = preCreatedEnqKdTasks[0]!.id;
        await taskRepo.putTask(ctx1, {
          ...preCreatedEnqKdTasks[0]!,
          assignedTeamId: zeroAllowedTeam.id,
          assignedPersonId: 'P-000002',
          assignedPersonIds: ['P-000002'],
        });

        const prepConv = await prepareEnquiryConversion(
          convEnqId,
          { useOrganisationId: barOrgId },
          'P-000001',
        );
        expect(prepConv.ok).toBe(true);
        const convMatterRes = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            fieldValues: structuredClone(createSeedStore().matters[0]!.fieldValues),
            conflictCheckRecord: {
              status: 'Cleared' as const,
              outcomeLabel: 'Cleared by fee earner' as const,
              declarationConfirmed: true,
              reviewerMessage: '',
              lastRunAtDisplay: '01 Dec 2026',
              lastRunById: 'P-000001',
              lastRunByName: 'Partner One',
              submittedAtDisplay: '01 Dec 2026',
              submittedById: 'P-000001',
              submittedByName: 'Partner One',
              approvedAtDisplay: null,
              approvedById: null,
              approvedByName: null,
              parties: [],
              matches: [],
              comments: [],
              runs: [],
            },
            engagementLetterStatus: 'Drafting',
            title: 'R935 Converted Blocked Matter',
            clientId: barOrgId,
            sourceEnquiryId: convEnqId,
            responsiblePartnerId: 'P-000002',
            supervisingPartnerId: 'P-000002',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: [],
          },
          { byId: 'P-000001', saveMode: 'submit_cleared' },
        );
        expect(convMatterRes.errors).toBeUndefined();
        const convMatterId = convMatterRes.matter!.id;

        const convMatterTasks = await taskRepo.listTasksLinkedToRecord<Task>(
          ctx1,
          'matter',
          convMatterId,
        );
        const completeOpeningTask = convMatterTasks.find(
          (t) => t.autoTrigger === 'complete_matter_opening',
        );
        expect(completeOpeningTask).toBeDefined();
        expect(completeOpeningTask?.assignedPersonId).toBeNull();
        expect(completeOpeningTask?.assignedTeamId).toBeNull();

        const carriedTaskAfter = await taskRepo.getTaskById<Task>(ctx1, carriedPreTaskId, {
          includeRestricted: true,
        });
        expect(carriedTaskAfter?.linkedRecords.some((lr) => lr.recordType === 'matter' && lr.recordId === convMatterId)).toBe(true);
        expect(carriedTaskAfter?.assignedPersonId).toBeNull();
        expect(carriedTaskAfter?.assignedPersonIds ?? []).toEqual([]);
        expect(carriedTaskAfter?.assignedTeamId).toBeNull();
      },
      { roles: ['partner', 'fee_earner', 'admin'], mfaVerified: true },
    );
  });

  it('R935: finance tasks, register discuss sign-off, key-date write/supersede reminders, and money-on-account quote chase respect active barriers', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx1 = testTenantCtx('P-000001');
    const matterRepo = getMatterRepository();
    const taskRepo = getTaskWorkflowRepository();
    const iqRepo = getIntakeQuoteRepository();
    const seed = loadCommittedSeedStore();

    const zeroAllowedTeam = seed.teams.find(
      (tm) => tm.active && !tm.memberIds.includes('P-000001') && !tm.leadIds.includes('P-000001'),
    )!;
    expect(zeroAllowedTeam).toBeDefined();

    // Seed M-000013 (clientId on seeded invoice PV/2026/0040, HAR001): ensure lead/partner are P-000002 (blocked) & owningTeamId is zeroAllowedTeam
    const seedTargetMatter = (await matterRepo.getMatterById<Matter>(ctx1, 'M-000013', {
      includeRestricted: true,
    }))!;
    expect(seedTargetMatter).toBeDefined();
    await matterRepo.putMatter(
      ctx1,
      {
        ...seedTargetMatter,
        responsiblePartnerId: 'P-000002',
        supervisingPartnerId: 'P-000002',
        leadFeeEarnerId: 'P-000002',
        owningTeamId: zeroAllowedTeam.id,
        teamMemberIds: ['P-000001', 'P-000002'],
      },
      { expectedRowVersion: seedTargetMatter.rowVersion ?? null },
    );

    let quoteOrgId = '';
    const barQuoteId = 'QTE-R935-MOA';
    await runAsActionActor(
      'P-000003',
      async () => {
        // Barrier on M-000013 allowing ONLY P-000001 & P-000003 (blocks P-000002 & zeroAllowedTeam)
        const bMatter = await createInformationBarrierAction({
          name: 'R935 Finance & KD Barrier',
          reason: 'Blocks P-000002 from finance, sign-off, and key-date reminder tasks',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: 'M-000013' }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
          ],
        });
        expect((bMatter as { ok: boolean }).ok).toBe(true);

        // Separate client org + quote barriered from P-000002 (allows P-000001 & P-000003) for MoA quoteId test
        const qo = await saveOrganisationAction({ legalName: 'R935 MoA Quote Org Ltd' }, {});
        quoteOrgId = (qo as { organisation: Organisation }).organisation.id;
        await iqRepo.putQuote(ctx1, {
          ...structuredClone(seed.quotes[0]!),
          id: barQuoteId,
          reference: barQuoteId,
          status: 'Sent',
          linkedPersonId: null,
          linkedOrganisationId: quoteOrgId,
          linkedEnquiryId: null,
          convertedMatterId: null,
        });
        const bQuoteOrg = await createInformationBarrierAction({
          name: 'R935 MoA Quote Barrier',
          reason: 'Blocks P-000002 on linked quote while leaving matter unbarriered',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: quoteOrgId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
          ],
        });
        expect((bQuoteOrg as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
    );

    await runAsActionActor(
      'P-000001',
      async () => {
        // 1. requestMatterBill: P-000002 & zeroAllowedTeam blocked -> null/null
        const billRes = await requestMatterBill(seedTargetMatter.matterNumber, 'P-000001');
        expect(isActionDenied(billRes)).toBe(false);
        if (!isActionDenied(billRes)) {
          const billTask = await taskRepo.getTaskById<Task>(ctx1, billRes.taskId!, {
            includeRestricted: true,
          });
          expect(billTask?.assignedPersonId).toBeNull();
          expect(billTask?.assignedTeamId).toBeNull();
        }

        // 2. recordInvoiceCreditControlAction ('escalate'): P-000002 & zeroAllowedTeam blocked -> null/null
        const ccRes = await recordInvoiceCreditControlAction(
          {
            invoiceNumber: 'PV/2026/0040',
            matterCode: seedTargetMatter.matterNumber,
            clientCode: 'HAR001',
            actionType: 'escalate',
            note: 'R935 barriered credit control escalation check',
          },
          'P-000001',
        );
        expect(isActionDenied(ccRes)).toBe(false);
        if (!isActionDenied(ccRes)) {
          const ccTask = await taskRepo.getTaskById<Task>(ctx1, ccRes.taskId!, {
            includeRestricted: true,
          });
          expect(ccTask?.assignedPersonId).toBeNull();
          expect(ccTask?.assignedTeamId).toBeNull();
        }

        // 3. transitionRegisterRecordService ('sign_off' + 'discuss'): blocked owner P-000002 -> unassigned task
        // Create as allow-listed P-000003 so P-000001 is a distinct approver (not self-approval)
        const signOffCreated = await runAsActionActor(
          'P-000003',
          () =>
            createRegisterRecordService(
              {
                registerTypeKey: 'sign_off',
                title: 'R935 Sign-Off Barriered Owner',
                matterId: 'M-000013',
                assignedApproverId: 'P-000001',
                fieldValues: { signOffKind: 'write_off', subtitle: 'R935 test' },
              },
              'P-000003',
            ),
          { roles: ['risk_compliance', 'partner', 'fee_earner'], mfaVerified: true },
        );
        if (!signOffCreated.ok) throw new Error(signOffCreated.message);
        const regRepo = getRegisterRepository();
        await regRepo.withTenantTransaction(ctx1, async (tx) => {
          await tx.query(
            `UPDATE register_records SET owner_id = $1 WHERE tenant_id = $2 AND id = $3`,
            ['P-000002', ctx1.tenantId, signOffCreated.record.id],
          );
        });
        const discussed = await transitionRegisterRecordService(
          {
            recordId: signOffCreated.record.id,
            transitionKey: 'discuss',
            comment: 'Discuss barriered sign-off',
          },
          'P-000001',
        );
        expect(discussed.ok).toBe(true);
        const signOffTask = (
          await taskRepo.listTasksLinkedToRecord<Task>(ctx1, 'matter', 'M-000013')
        ).find((t) => t.title.includes('R935 Sign-Off Barriered Owner'));
        expect(signOffTask).toBeDefined();
        expect(signOffTask?.assignedPersonId).toBeNull();

        // 4. Key-date create (commitKeyDateDomainWritesInPostgres) & supersede (supersedeConfirmedKeyDateRecord)
        // & reminder scheduler sweep for pre-barrier key dates on M-000013
        const todayIso = new Date().toISOString().slice(0, 10);
        const todayPlus1 = new Date(Date.now() + 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10);
        const kdCreated = await createOrProposeKeyDateRecord(
          {
            matterId: 'M-000013',
            keyDateTypeId: 'court_deadline',
            title: 'R935 KeyDate Barrier Check',
            dueDate: todayPlus1,
            teamId: zeroAllowedTeam.id,
            responsiblePersonIds: ['P-000001'],
          },
          'P-000001',
        );
        expect(kdCreated, JSON.stringify(kdCreated)).toMatchObject({ ok: true });
        const kdTasksAfterCreate = await taskRepo.listTasksByIdsOrIdempotencyKeys<Task>(ctx1, {
          keyDateIds: [kdCreated.keyDate!.id],
        });
        expect(kdTasksAfterCreate.length).toBeGreaterThan(0);
        for (const rt of kdTasksAfterCreate) {
          expect(rt.assignedPersonIds ?? []).not.toContain('P-000002');
          expect(rt.assignedPersonId).toBe('P-000001');
          expect(rt.assignedTeamId).toBeNull();
        }

        const kdSuperseded = await supersedeConfirmedKeyDateRecord(
          kdCreated.keyDate!.id,
          {
            title: 'R935 KeyDate Superseded Check',
            dueDate: todayPlus1,
            teamId: zeroAllowedTeam.id,
            responsiblePersonIds: ['P-000001'],
          },
          'Updated date preserving barrier checks',
          'P-000001',
        );
        expect(kdSuperseded, JSON.stringify(kdSuperseded)).toMatchObject({ ok: true });
        const kdTasksAfterSupersede = await taskRepo.listTasksByIdsOrIdempotencyKeys<Task>(ctx1, {
          keyDateIds: [kdSuperseded.replacementKeyDate!.id],
        });
        expect(kdTasksAfterSupersede.length).toBeGreaterThan(0);
        for (const rt of kdTasksAfterSupersede) {
          expect(rt.assignedPersonIds ?? []).not.toContain('P-000002');
          expect(rt.assignedPersonId).toBe('P-000001');
          expect(rt.assignedTeamId).toBeNull();
        }

        // Pre-barrier key dates on M-000013 processed by reminder scheduler:
        // (a) all-blocked P-000002 + zeroAllowedTeam suppresses task creation (R29/R97 fail-closed)
        // (b) mixed ['P-000001', 'P-000002'] + zeroAllowedTeam keeps P-000001, strips P-000002, and clears blocked team queue
        const keyDateRepo = getKeyDateRepository();
        const preBarrierKd = makeSampleKeyDate({
          id: 'KD-R935-PRE',
          matterId: 'M-000013',
          keyDateTypeId: 'milestone',
          category: 'internal_milestone',
          title: 'R935 Pre-Barrier Reminder Target',
          dueDate: todayIso,
          teamId: zeroAllowedTeam.id,
          responsiblePersonIds: ['P-000002'],
          status: 'confirmed',
          version: 1,
        });
        const preBarrierMixedKd = makeSampleKeyDate({
          id: 'KD-R935-PRE-MIXED',
          matterId: 'M-000013',
          keyDateTypeId: 'milestone',
          category: 'internal_milestone',
          title: 'R935 Pre-Barrier Mixed Reminder Target',
          dueDate: todayIso,
          teamId: zeroAllowedTeam.id,
          responsiblePersonIds: ['P-000001', 'P-000002'],
          status: 'confirmed',
          version: 1,
        });
        await keyDateRepo.putKeyDate(ctx1, preBarrierKd, {
          expectedVersion: null,
          hasRestrictedMatterAccess: true,
        });
        await keyDateRepo.putKeyDate(ctx1, preBarrierMixedKd, {
          expectedVersion: null,
          hasRestrictedMatterAccess: true,
        });
        const kdSweep = await executeKeyDateRemindersForTenant(ctx1, {
          triggerSource: 'manual',
          triggeredById: 'P-000004',
        });
        expect(kdSweep.outcome).toBe('executed');
        const preKdTasks = await taskRepo.listTasksByIdsOrIdempotencyKeys<Task>(ctx1, {
          keyDateIds: ['KD-R935-PRE'],
        });
        expect(preKdTasks.length).toBe(0);
        const preMixedKdTasks = await taskRepo.listTasksByIdsOrIdempotencyKeys<Task>(ctx1, {
          keyDateIds: ['KD-R935-PRE-MIXED'],
        });
        expect(preMixedKdTasks.length).toBeGreaterThan(0);
        for (const rt of preMixedKdTasks) {
          expect(rt.assignedPersonId).toBe('P-000001');
          expect(rt.assignedPersonIds ?? []).toEqual(['P-000001']);
          expect(rt.assignedTeamId).toBeNull();
        }
      },
      { roles: ['partner', 'fee_earner', 'finance'], mfaVerified: true },
    );

    // 5. Money on Account chase escalation with barriered request.quoteId:
    // Matter is unbarriered so P-000002 CAN access matter, yet quote's org barrier excludes P-000002
    // -> MoA chase escalation must skip P-000002 and fall through to allow-listed P-000001.
    const visOrgRes = await runAsActionActor(
      'P-000001',
      () => saveOrganisationAction({ legalName: 'R935 Unbarriered MoA Org Ltd' }, {}),
      { roles: ['partner'], mfaVerified: true },
    );
    const visOrgId = (visOrgRes as { organisation: Organisation }).organisation.id;
    const rawBaseCfg = getActiveTenantConfiguration();
    const rawJson = notALawFirmConfig;
    const moaTestCfg = loadAndValidateTenantConfig(
      {
        ...rawJson,
        tenantId: rawBaseCfg.tenantId,
        moneyOnAccount: {
          ...rawJson.moneyOnAccount,
          enabled: true,
          paymentReferencePrefix: 'NALF',
          clientAccount: {
            accountName: 'Updated Client Account',
            bankName: 'Updated Clearing Bank',
            sortCode: '12-34-56',
            accountNumber: '87654321',
            iban: 'GB29NWBK60161331926819',
            bic: 'NWBKGB2L',
            allowDemoPlaceholderDetails: false,
          },
        },
        chasing: {
          engagementLetter: {
            enabled: false,
            sendEmails: false,
            firstChaseDays: 7,
            secondChaseDays: 14,
            escalateTaskDays: 21,
          },
          quote: {
            enabled: false,
            sendEmails: false,
            firstChaseDays: 7,
            secondChaseDays: 14,
            escalateTaskDays: 21,
          },
          moneyOnAccount: {
            enabled: true,
            sendEmails: true,
            firstChaseDays: 7,
            secondChaseDays: 14,
            escalateTaskDays: 21,
          },
        },
        integrations: {
          ...rawJson.integrations,
          email: {
            provider: 'dev_catcher',
            senderAddress: 'noreply@s109b-moa-test.example',
          },
        },
      },
      {},
      'test',
      'multi_tenant',
    );
    setActiveTenantConfigForTesting(moaTestCfg as unknown as Record<string, unknown>, {
      authentication: { requireMfaForSignIn: false },
    });
    try {
      await runAsActionActor(
        'P-000004',
        () =>
          saveMoneyOnAccountConfigAction(
            {
              enabled: true,
              paymentReferencePrefix: 'NALF',
              clientAccount: {
                accountName: 'Updated Client Account',
                bankName: 'Updated Clearing Bank',
                sortCode: '12-34-56',
                accountNumber: '87654321',
                iban: 'GB29NWBK60161331926819',
                bic: 'NWBKGB2L',
                allowDemoPlaceholderDetails: false,
              },
            },
            'Enable MoA for R935 quote chase test',
          ),
        { roles: ['admin'], mfaVerified: true },
      );

      const moaMatterRes = await runAsActionActor(
        'P-000002',
        () =>
          saveMatterRecord(
            {
              ...cloneSeedMatterTemplate(),
              fieldValues: structuredClone(createSeedStore().matters[0]!.fieldValues),
              conflictCheckRecord: {
                status: 'Cleared' as const,
                outcomeLabel: 'Cleared by fee earner' as const,
                declarationConfirmed: true,
                reviewerMessage: '',
                lastRunAtDisplay: '01 Dec 2026',
                lastRunById: 'P-000002',
                lastRunByName: 'Fee Earner Two',
                submittedAtDisplay: '01 Dec 2026',
                submittedById: 'P-000002',
                submittedByName: 'Fee Earner Two',
                approvedAtDisplay: null,
                approvedById: null,
                approvedByName: null,
                parties: [],
                matches: [],
                comments: [],
                runs: [],
              },
              engagementLetterStatus: 'Drafting',
              title: 'R935 MoA Quote Chase Matter',
              clientId: visOrgId,
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000002',
              teamMemberIds: ['P-000001', 'P-000002'],
              retainerMoniesOnAccountPence: 25_000,
            },
            { byId: 'P-000002', saveMode: 'submit_cleared' },
          ),
        { roles: ['fee_earner', 'partner'], mfaVerified: false },
      );
      expect(moaMatterRes.errors).toBeUndefined();
      const moaMatterId = moaMatterRes.matter!.id;

      const sentMoa = await runAsActionActor(
        'P-000002',
        () =>
          createAndSendMoneyOnAccountRequestAction({
            matterId: moaMatterId,
            requestedAmountPence: 25_000,
            recipientEmail: 'moa-r935@example.invalid',
            recipientName: 'MoA Client',
            idempotencyKey: 'r935-moa-quote-chase',
          }),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      if (!sentMoa.ok) throw new Error(String(sentMoa.error));

      // Attach barriered quoteId to the MoA request
      const moaRepo = getMoneyOnAccountRepository();
      await moaRepo.withTenantTransaction(ctx1, async (tx) => {
        await tx.query(
          `UPDATE money_on_account_requests SET quote_id = $1 WHERE tenant_id = $2 AND id = $3`,
          [barQuoteId, ctx1.tenantId, sentMoa.request.id],
        );
      });
      const chasingRepo = getChasingRepository();
      const activeChase = await chasingRepo.getActiveChaseForEntity(ctx1, {
        entityKind: 'money_on_account',
        entityId: sentMoa.request.id,
      });
      expect(activeChase).not.toBeNull();
      const sentAtDate = new Date(activeChase!.sentAt);
      const addDays = (d: Date, days: number) =>
        new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
      const dummySender: EmailSender = {
        provider: 'dev_catcher',
        send: async () => ({
          status: 'sent',
          provider: 'dev_catcher',
          providerMessageId: 'r935-msg',
        }),
      };

      for (const offsetDays of [7, 14, 21]) {
        const res = await executeCommunicationChasesForTenant(ctx1, {
          triggerSource: 'manual',
          triggeredById: 'P-000004',
          tenantConfig: moaTestCfg,
          emailSender: dummySender,
          now: addDays(sentAtDate, offsetDays),
        });
        expect(res.outcome).toBe('executed');
      }

      const moaTasks = await taskRepo.listTasksLinkedToRecord<Task>(ctx1, 'matter', moaMatterId);
      const escTask = moaTasks.find(
        (t) =>
          t.autoTrigger === 'communication_chase_escalation' &&
          t.title.includes(sentMoa.request.paymentReference),
      );
      expect(escTask).toBeDefined();
      expect(escTask?.assignedPersonId).toBe('P-000001');
      expect(escTask?.assignedPersonId).not.toBe('P-000002');
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  }, 60_000);

  it('Suggestion 3: listAuditEntriesForRecord filters key_date (direct and composite prefix) and task key-date links without false-positive hiding', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx1 = testTenantCtx('P-000001');
    const taskRepo = getTaskWorkflowRepository();
    const auditRepo = getAuditRepository();
    const seed = loadCommittedSeedStore();

    let barOrgId = '';
    let visOrgId = '';
    let barEnqId = '';
    let visEnqId = '';
    let barMatterId = '';
    let barKdId = '';
    let visKdId = '';
    let kdTaskId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const barOrgRes = await saveOrganisationAction({ legalName: 'Sug3 Barriered Audit Org' }, {});
        expect(isActionDenied(barOrgRes)).toBe(false);
        barOrgId = (barOrgRes as { organisation: Organisation }).organisation.id;

        const visOrgRes = await saveOrganisationAction({ legalName: 'Sug3 Visible Audit Org' }, {});
        expect(isActionDenied(visOrgRes)).toBe(false);
        visOrgId = (visOrgRes as { organisation: Organisation }).organisation.id;

        const bRes = await createInformationBarrierAction({
          name: 'Suggestion 3 Audit Org Wall',
          reason: 'Verify scoped key_date and task audit visibility',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: barOrgId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        });
        expect(isActionDenied(bRes)).toBe(false);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await runAsActionActor(
      'P-000001',
      async () => {
        const barEnqRes = await saveEnquiryRecord(
          {
            firstName: 'Sug3',
            lastName: 'BarrieredEnq',
            email: 'sug3-bar@example.invalid',
            phone: '029 2018 9360',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'Sug3 Barriered Enquiry',
            notes: 'Hidden from P-000002',
            linkedOrganisationId: barOrgId,
            assignedToId: 'P-000001',
            privacyNoticeGiven: true,
          },
          { byId: 'P-000001' },
        );
        expect(barEnqRes.enquiry).toBeDefined();
        barEnqId = barEnqRes.enquiry!.id;

        const visEnqRes = await saveEnquiryRecord(
          {
            firstName: 'Sug3',
            lastName: 'VisibleEnq',
            email: 'sug3-vis@example.invalid',
            phone: '029 2018 9361',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'Sug3 Visible Enquiry',
            notes: 'Visible to P-000002',
            linkedOrganisationId: visOrgId,
            assignedToId: 'P-000001',
            privacyNoticeGiven: true,
          },
          { byId: 'P-000001' },
        );
        expect(visEnqRes.enquiry).toBeDefined();
        visEnqId = visEnqRes.enquiry!.id;

        const barMatterRes = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            fieldValues: structuredClone(seed.matters[0]!.fieldValues),
            engagementLetterStatus: 'Drafting',
            title: 'Sug3 Barriered Audit Matter',
            clientId: barOrgId,
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000001',
            teamMemberIds: ['P-000001'],
            parties: [],
          },
          { byId: 'P-000001', saveMode: 'draft' },
        );
        expect(barMatterRes.errors, JSON.stringify(barMatterRes)).toBeUndefined();
        expect(barMatterRes.matter, JSON.stringify(barMatterRes)).not.toBeNull();
        barMatterId = barMatterRes.matter!.id;

        const barKdRes = await createOrProposeKeyDateRecord(
          {
            enquiryId: barEnqId,
            keyDateTypeId: 'limitation',
            title: 'Sug3 Barriered Enquiry Key Date',
            dueDate: '2027-07-01',
            responsiblePersonIds: ['P-000001'],
          },
          'P-000001',
        );
        expect(barKdRes.ok).toBe(true);
        barKdId = barKdRes.keyDate!.id;

        const visKdRes = await createOrProposeKeyDateRecord(
          {
            enquiryId: visEnqId,
            keyDateTypeId: 'limitation',
            title: 'Sug3 Visible Enquiry Key Date',
            dueDate: '2027-07-02',
            responsiblePersonIds: ['P-000001'],
          },
          'P-000001',
        );
        expect(visKdRes.ok).toBe(true);
        visKdId = visKdRes.keyDate!.id;

        kdTaskId = await taskRepo.allocateNextTaskId(ctx1);
        await taskRepo.putTask(ctx1, {
          id: kdTaskId,
          reference: kdTaskId,
          title: 'Sug3 Task Linked Via KeyDate Only',
          description: 'Must be hidden via linkedKeyDateId barrier check',
          taskTypeId: 'task_type.review',
          priorityId: 'task_priority.normal',
          dueAt: '2027-07-01',
          assignedTeamId: null,
          assignedPersonId: 'P-000001',
          assignedPersonIds: ['P-000001'],
          status: 'To do',
          linkedRecords: [{ recordType: 'key_date' as unknown as 'matter', recordId: barKdId }],
          linkedKeyDateId: barKdId,
          autoTrigger: null,
          createdById: 'P-000001',
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedById: 'P-000001',
          updatedAt: '2026-12-01T10:00:00.000Z',
          completedById: null,
          completedAt: null,
          comments: [],
        });

        await Promise.all([
          auditRepo.appendAuditEntry(ctx1, {
            id: 'AU-SUG3-KD-DIRECT',
            recordType: 'key_date',
            recordId: barKdId,
            action: 'create',
            field: 'dueDate',
            oldValue: null,
            newValue: '2027-07-01',
            byId: 'P-000001',
            at: '2026-12-01T10:00:00.000Z',
          }),
          auditRepo.appendAuditEntry(ctx1, {
            id: 'AU-SUG3-KD-COMP-ENQ',
            recordType: 'key_date',
            recordId: `${barEnqId}:limitation`,
            action: 'create',
            field: 'notApplicable',
            oldValue: null,
            newValue: 'barriered enquiry composite audit',
            byId: 'P-000001',
            at: '2026-12-01T10:00:00.000Z',
          }),
          auditRepo.appendAuditEntry(ctx1, {
            id: 'AU-SUG3-KD-COMP-VIS',
            recordType: 'key_date',
            recordId: `${visEnqId}:limitation`,
            action: 'create',
            field: 'notApplicable',
            oldValue: null,
            newValue: 'visible enquiry composite audit',
            byId: 'P-000001',
            at: '2026-12-01T10:00:00.000Z',
          }),
          auditRepo.appendAuditEntry(ctx1, {
            id: 'AU-SUG3-KD-COMP-MATTER',
            recordType: 'key_date',
            recordId: `${barMatterId}:limitation`,
            action: 'create',
            field: 'notApplicable',
            oldValue: null,
            newValue: 'barriered matter composite audit',
            byId: 'P-000001',
            at: '2026-12-01T10:00:00.000Z',
          }),
          auditRepo.appendAuditEntry(ctx1, {
            id: 'AU-SUG3-KD-VIS',
            recordType: 'key_date',
            recordId: visKdId,
            action: 'create',
            field: 'dueDate',
            oldValue: null,
            newValue: '2027-07-02',
            byId: 'P-000001',
            at: '2026-12-01T10:00:00.000Z',
          }),
          auditRepo.appendAuditEntry(ctx1, {
            id: 'AU-SUG3-TASK-KD',
            recordType: 'task',
            recordId: kdTaskId,
            action: 'create',
            field: null,
            oldValue: null,
            newValue: 'task via key date',
            byId: 'P-000001',
            at: '2026-12-01T10:00:00.000Z',
          }),
        ]);
      },
      { roles: ['partner', 'fee_earner'], mfaVerified: true },
    );

    // Blocked user P-000002 cannot view barriered key_date, composite hidden prefixes, or key-date-linked task audit entries
    await runAsActionActor(
      'P-000002',
      async () => {
        expect(await listAuditEntriesForRecord('key_date', barKdId, 'P-000002')).toEqual([]);
        expect(await listAuditEntriesForRecord('key_date', `${barEnqId}:limitation`, 'P-000002')).toEqual([]);
        expect(await listAuditEntriesForRecord('key_date', `${barMatterId}:limitation`, 'P-000002')).toEqual([]);
        expect(await listAuditEntriesForRecord('task', kdTaskId, 'P-000002')).toEqual([]);

        // Visible enquiry direct key_date and composite enquiry prefix remain visible (no false-positive hiding)
        expect((await listAuditEntriesForRecord('key_date', visKdId, 'P-000002')).length).toBeGreaterThan(0);
        expect(
          (await listAuditEntriesForRecord('key_date', `${visEnqId}:limitation`, 'P-000002')).length,
        ).toBeGreaterThan(0);
      },
      { roles: ['partner', 'fee_earner'] },
    );

    // Allow-listed P-000001 sees all four hidden audit records cleanly
    await runAsActionActor(
      'P-000001',
      async () => {
        expect((await listAuditEntriesForRecord('key_date', barKdId, 'P-000001')).length).toBeGreaterThan(0);
        expect(
          (await listAuditEntriesForRecord('key_date', `${barEnqId}:limitation`, 'P-000001')).length,
        ).toBeGreaterThan(0);
        expect(
          (await listAuditEntriesForRecord('key_date', `${barMatterId}:limitation`, 'P-000001')).length,
        ).toBeGreaterThan(0);
        expect((await listAuditEntriesForRecord('task', kdTaskId, 'P-000001')).length).toBeGreaterThan(0);
      },
      { roles: ['partner', 'fee_earner'] },
    );
  });

  it('R938: key-date writes, assignEnquiryRecord, and system task writes pass the write transaction client to listActiveBarriersForTargetsInTx', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx1 = testTenantCtx('P-000001');
    const matterRepo = getMatterRepository();
    const seedMatter = (await matterRepo.getMatterById<Matter>(ctx1, 'M-000013', {
      includeRestricted: true,
    }))!;
    expect(seedMatter).toBeDefined();

    type BarrierTargetsArg = {
      matterIds?: readonly string[];
      personIds?: readonly string[];
      organisationIds?: readonly string[];
      documentIds?: readonly string[];
    };
    const origInTx =
      TenantInformationBarrierRepository.prototype.listActiveBarriersForTargetsInTx;
    const origNonTx =
      TenantInformationBarrierRepository.prototype.listActiveBarriersForTargets;
    const inTxCalls: Array<{ hasQuery: boolean; targets: BarrierTargetsArg }> = [];
    const nonTxCalls: Array<{ targets: BarrierTargetsArg }> = [];

    const inTxSpy = vi
      .spyOn(TenantInformationBarrierRepository.prototype, 'listActiveBarriersForTargetsInTx')
      .mockImplementation(async function (this: TenantInformationBarrierRepository, tx, ctx, targets) {
        inTxCalls.push({
          hasQuery: Boolean(tx && typeof tx.query === 'function'),
          targets: targets as BarrierTargetsArg,
        });
        return origInTx.call(this, tx, ctx, targets);
      });
    const nonTxSpy = vi
      .spyOn(TenantInformationBarrierRepository.prototype, 'listActiveBarriersForTargets')
      .mockImplementation(async function (this: TenantInformationBarrierRepository, ctx, targets) {
        nonTxCalls.push({ targets: targets as BarrierTargetsArg });
        return origNonTx.call(this, ctx, targets);
      });

    try {
      await runAsActionActor(
        'P-000001',
        async () => {
          const testOrgRes = await saveOrganisationAction({ legalName: 'R938 Enq Tx Org Ltd' }, {});
          const testOrgId = (testOrgRes as { organisation: Organisation }).organisation.id;

          // 1. Key-date write (`commitKeyDateDomainWritesInPostgres` -> `sanitizeTasksForSystemWriteInPlace`)
          const tomorrowIso = new Date(Date.now() + 24 * 60 * 60 * 1000)
            .toISOString()
            .slice(0, 10);
          inTxCalls.length = 0;
          nonTxCalls.length = 0;
          const kdRes = await createOrProposeKeyDateRecord(
            {
              matterId: 'M-000013',
              keyDateTypeId: 'court_deadline',
              title: 'R938 Transactional Check Key Date',
              dueDate: tomorrowIso,
              responsiblePersonIds: ['P-000001'],
            },
            'P-000001',
          );
          expect(kdRes.ok).toBe(true);
          expect(
            inTxCalls.some(
              (c) =>
                c.hasQuery &&
                Array.isArray(c.targets.matterIds) &&
                c.targets.matterIds.includes('M-000013'),
            ),
          ).toBe(true);
          expect(nonTxCalls.some((c) => Array.isArray(c.targets.matterIds))).toBe(false);

          // 2. Enquiry assignment (`assignEnquiryRecord` -> `sanitizeEnquiryContactTaskAssignments`)
          const enqCreated = await saveEnquiryRecord(
            {
              takenById: 'P-000001',
              channelId: 'enquiry_channel.phone',
              firstName: 'R938',
              lastName: 'EnquiryTxCheck',
              callingOnBehalfOf: 'R938 Enq Tx Org Ltd',
              email: 'r938-enq@example.invalid',
              phone: '029 2018 9380',
              preferredContactMethodId: 'contact_method.email',
              practiceAreaId: 'work_type.real_estate_and_property',
              sourceId: 'record_source.website',
              summary: 'R938 Transactional Sanitiser Enquiry',
              notes: 'Checks assignEnquiryRecord in-tx sanitiser',
              linkedOrganisationId: testOrgId,
              assignedToId: 'P-000002',
              privacyNoticeGiven: true,
            },
            { byId: 'P-000001' },
          );
          expect(enqCreated.enquiry).toBeDefined();

          inTxCalls.length = 0;
          nonTxCalls.length = 0;
          const assigned = await assignEnquiryRecord(
            enqCreated.enquiry!.id,
            'P-000001',
            null,
            'P-000001',
          );
          expect(assigned.error).toBeUndefined();
          expect(
            inTxCalls.some(
              (c) =>
                c.hasQuery &&
                Array.isArray(c.targets.organisationIds) &&
                c.targets.organisationIds.includes(testOrgId),
            ),
          ).toBe(true);
          expect(
            nonTxCalls.some(
              (c) =>
                Array.isArray(c.targets.organisationIds) &&
                c.targets.organisationIds.includes(testOrgId),
            ),
          ).toBe(false);

          // 3. Finance bill request (`requestMatterBill` -> `sanitizeSystemTaskAssignment` + `saveTaskRecord` in one tx)
          inTxCalls.length = 0;
          nonTxCalls.length = 0;
          const billRes = await requestMatterBill(seedMatter.matterNumber, 'P-000001');
          expect(isActionDenied(billRes)).toBe(false);
          expect(
            inTxCalls.some(
              (c) =>
                c.hasQuery &&
                Array.isArray(c.targets.matterIds) &&
                c.targets.matterIds.includes('M-000013'),
            ),
          ).toBe(true);
          expect(nonTxCalls.some((c) => Array.isArray(c.targets.matterIds))).toBe(false);
        },
        { roles: ['partner', 'fee_earner', 'finance'], mfaVerified: true },
      );
    } finally {
      inTxSpy.mockRestore();
      nonTxSpy.mockRestore();
    }
  });

  it('R939: sanitizeTasksForSystemWriteInPlace batches 10 tasks into a single barrier lookup', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx3 = testTenantCtx('P-000003');
    const seed = loadCommittedSeedStore();
    const partyRepo = getPartyRepository();
    const iqRepo = getIntakeQuoteRepository();
    const docRepo = new TenantDocumentRepository();
    const matterRepo = getMatterRepository();
    const kdRepo = getKeyDateRepository();
    const hrRepo = getHrAndRbacRepository();
    const taskRepo = getTaskWorkflowRepository();

    let blockedPersonClientId = '';
    let blockedOrgClientId = '';
    let blockedEnqId = '';
    let draftEnqId = '';
    const unbarredMatterId = 'M-R939-UNBARRED';
    const blockedQuoteId = 'QTE-R939-BLOCKED';
    const blockedDocId = 'DOC-R939-BLOCKED';
    const barrieredKdId = 'KD-R939-BARRIERED';
    const blockedOnlyTeamId = 'TM-R939-BLOCKED';
    const allowedTeamId = 'TM-R939-ALLOWED';

    await runAsActionActor(
      'P-000003',
      async () => {
        const teamTemplate = structuredClone(seed.teams[0]!);
        await hrRepo.putTeam(ctx3, {
          ...teamTemplate,
          id: blockedOnlyTeamId,
          name: 'R939 Blocked Only Team',
          memberIds: ['P-000002'],
          leadIds: [],
          active: true,
        });
        await hrRepo.putTeam(ctx3, {
          ...teamTemplate,
          id: allowedTeamId,
          name: 'R939 Allowed Team',
          memberIds: ['P-000001', 'P-000002'],
          leadIds: [],
          active: true,
        });

        const bpRes = await savePersonAction({ firstName: 'R939', surname: 'BlockedPerson' }, {});
        expect(isActionDenied(bpRes)).toBe(false);
        blockedPersonClientId = (bpRes as { person: Person }).person.id;

        const boRes = await saveOrganisationAction({ legalName: 'R939 Blocked Org Ltd' }, {});
        expect(isActionDenied(boRes)).toBe(false);
        blockedOrgClientId = (boRes as { organisation: Organisation }).organisation.id;

        const cleanOrgRes = await saveOrganisationAction({ legalName: 'R939 Open Client Org Ltd' }, {});
        expect(isActionDenied(cleanOrgRes)).toBe(false);
        const cleanOrgId = (cleanOrgRes as { organisation: Organisation }).organisation.id;

        await matterRepo.putMatter(
          ctx3,
          makeMinimalMatter({
            id: unbarredMatterId,
            matterNumber: 'NLF-R939-OPEN',
            title: 'R939 Unbarred Matter',
            clientId: cleanOrgId,
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
          }),
          { expectedRowVersion: null },
        );

        const blockedEnqRes = await saveEnquiryRecord(
          {
            takenById: 'P-000003',
            channelId: 'enquiry_channel.phone',
            firstName: 'R939',
            lastName: 'BlockedEnqContact',
            callingOnBehalfOf: 'R939 Blocked Org Ltd',
            email: 'r939-blocked-enq@example.invalid',
            phone: '029 2018 9390',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R939 Barriered Enquiry',
            notes: 'Protected enquiry for R939 batch check',
            linkedOrganisationId: blockedOrgClientId,
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003' },
        );
        expect(blockedEnqRes.errors).toBeUndefined();
        blockedEnqId = blockedEnqRes.enquiry!.id;

        const draftEnqRes = await saveEnquiryRecord(
          {
            takenById: 'P-000003',
            channelId: 'enquiry_channel.phone',
            firstName: 'R939',
            lastName: 'DraftEnqContact',
            callingOnBehalfOf: 'R939 Open Client Org Ltd',
            email: 'r939-draft-enq@example.invalid',
            phone: '029 2018 9391',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.real_estate_and_property',
            sourceId: 'record_source.website',
            summary: 'R939 Draft Enquiry',
            notes: 'Draft enquiry for R939 batch check',
            linkedOrganisationId: cleanOrgId,
            status: 'Draft',
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003' },
        );
        expect(draftEnqRes.errors).toBeUndefined();
        draftEnqId = draftEnqRes.enquiry!.id;
        if (draftEnqRes.enquiry!.status !== 'Draft') {
          await iqRepo.putEnquiry(ctx3, {
            ...draftEnqRes.enquiry!,
            status: 'Draft',
            createdById: 'P-000003',
            takenById: 'P-000003',
          });
        }

        const quoteTemplate = structuredClone(seed.quotes[0]!);
        await iqRepo.putQuote(ctx3, {
          ...quoteTemplate,
          id: blockedQuoteId,
          reference: blockedQuoteId,
          status: 'Sent',
          linkedPersonId: null,
          linkedOrganisationId: blockedOrgClientId,
          linkedEnquiryId: null,
          convertedMatterId: null,
        });

        await docRepo.putDocument(ctx3, {
          id: blockedDocId,
          tenantId: ctx3.tenantId,
          templateId: 'TPL-R939',
          templateVersionId: 'TPLV-R939',
          templateVersionNumber: 1,
          title: 'R939 Client-Cascading Document',
          fileName: 'r939-doc.docx',
          documentType: 'letter',
          templateName: 'TPL-R939',
          outputFormat: 'docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          fileSizeBytes: 64,
          fileSha256: 'hash-r939-doc',
          storageProvider: 'local-fs',
          storageKey: 'docs/r939-doc.docx',
          primaryClientId: blockedOrgClientId,
          generatedByUserId: 'P-000003',
          generatedAt: '2026-11-30T10:00:00.000Z',
          isDeleted: false,
        });

        const r939Kd = makeSampleKeyDate({
          id: barrieredKdId,
          matterId: 'M-000013',
          enquiryId: undefined,
          title: 'R939 Barriered Matter Key Date',
        });
        await kdRepo.putKeyDate(ctx3, r939Kd, { expectedVersion: null });

        const bRes = await createInformationBarrierAction({
          name: 'R939 Batch Sanitizer Barrier',
          reason: 'Verify 10-task system write batching',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'matter', targetId: 'M-000013' },
            { targetType: 'person', targetId: blockedPersonClientId },
            { targetType: 'organisation', targetId: blockedOrgClientId },
          ],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
          ],
        });
        expect((bRes as { ok: boolean }).ok).toBe(true);
      },
      { roles: ['partner', 'risk_compliance', 'fee_earner', 'managing_partner'], mfaVerified: true },
    );

    const baseTask = structuredClone(seed.tasks[0]!);
    const makeBatchTask = (
      idx: number,
      patch: Partial<Task> & Pick<Task, 'linkedRecords'>,
    ): Task => ({
      ...structuredClone(baseTask),
      id: `T-R939-${idx}`,
      title: `R939 Batch Task ${idx}`,
      status: 'To do',
      linkedKeyDateId: null,
      ...patch,
    });

    const tenTasks: Task[] = [
      makeBatchTask(1, {
        linkedRecords: [{ recordType: 'matter', recordId: 'M-000013' }],
        assignedPersonId: 'P-000002',
        assignedPersonIds: ['P-000002', 'P-000001'],
        assignedTeamId: blockedOnlyTeamId,
      }),
      makeBatchTask(2, {
        linkedRecords: [{ recordType: 'matter', recordId: 'M-000013' }],
        assignedPersonId: 'P-000001',
        assignedPersonIds: ['P-000001'],
        assignedTeamId: allowedTeamId,
      }),
      makeBatchTask(3, {
        linkedRecords: [{ recordType: 'person', recordId: blockedPersonClientId }],
        assignedPersonId: 'P-000002',
        assignedPersonIds: ['P-000002'],
        assignedTeamId: null,
      }),
      makeBatchTask(4, {
        linkedRecords: [{ recordType: 'organisation', recordId: blockedOrgClientId }],
        assignedPersonId: 'P-000002',
        assignedPersonIds: ['P-000002'],
        assignedTeamId: null,
      }),
      makeBatchTask(5, {
        linkedRecords: [{ recordType: 'document' as never, recordId: blockedDocId }],
        assignedPersonId: 'P-000002',
        assignedPersonIds: ['P-000002', 'P-000001'],
        assignedTeamId: blockedOnlyTeamId,
      }),
      makeBatchTask(6, {
        linkedRecords: [{ recordType: 'enquiry', recordId: blockedEnqId }],
        assignedPersonId: 'P-000002',
        assignedPersonIds: ['P-000002'],
        assignedTeamId: null,
      }),
      makeBatchTask(7, {
        linkedRecords: [{ recordType: 'enquiry', recordId: draftEnqId }],
        assignedPersonId: 'P-000001',
        assignedPersonIds: ['P-000001', 'P-000003'],
        assignedTeamId: null,
      }),
      makeBatchTask(8, {
        linkedRecords: [{ recordType: 'quote', recordId: blockedQuoteId }],
        assignedPersonId: 'P-000002',
        assignedPersonIds: ['P-000002', 'P-000001'],
        assignedTeamId: allowedTeamId,
      }),
      makeBatchTask(9, {
        linkedRecords: [],
        linkedKeyDateId: barrieredKdId,
        assignedPersonId: 'P-000002',
        assignedPersonIds: ['P-000002'],
        assignedTeamId: null,
      }),
      makeBatchTask(10, {
        linkedRecords: [{ recordType: 'matter', recordId: unbarredMatterId }],
        assignedPersonId: 'P-000002',
        assignedPersonIds: ['P-000002'],
        assignedTeamId: blockedOnlyTeamId,
      }),
    ];

    // Warm party lookup before starting spies
    await partyRepo.getPersonById<Person>(ctx3, 'P-000001');

    const inTxSpy = vi.spyOn(
      TenantInformationBarrierRepository.prototype,
      'listActiveBarriersForTargetsInTx',
    );
    const nonTxSpy = vi.spyOn(
      TenantInformationBarrierRepository.prototype,
      'listActiveBarriersForTargets',
    );
    const mattersSpy = vi.spyOn(
      TenantMatterRepository.prototype,
      'listMattersUnfilteredByIdsOrSources',
    );

    try {
      await taskRepo.withTenantTransaction(ctx3, async (tx) => {
        await sanitizeTasksForSystemWriteInPlace(ctx3, tenTasks, { tx });
      });

      expect(inTxSpy).toHaveBeenCalledTimes(1);
      expect(nonTxSpy).toHaveBeenCalledTimes(0);
      expect(mattersSpy.mock.calls.length).toBeLessThanOrEqual(1);

      expect(tenTasks[0]!.assignedPersonId).toBe('P-000001');
      expect(tenTasks[0]!.assignedPersonIds).toEqual(['P-000001']);
      expect(tenTasks[0]!.assignedTeamId).toBeNull();

      expect(tenTasks[1]!.assignedPersonId).toBe('P-000001');
      expect(tenTasks[1]!.assignedPersonIds).toEqual(['P-000001']);
      expect(tenTasks[1]!.assignedTeamId).toBe(allowedTeamId);

      expect(tenTasks[2]!.assignedPersonId).toBeNull();
      expect(tenTasks[2]!.assignedPersonIds).toEqual([]);

      expect(tenTasks[3]!.assignedPersonId).toBeNull();
      expect(tenTasks[3]!.assignedPersonIds).toEqual([]);

      expect(tenTasks[4]!.assignedPersonId).toBe('P-000001');
      expect(tenTasks[4]!.assignedPersonIds).toEqual(['P-000001']);
      expect(tenTasks[4]!.assignedTeamId).toBeNull();

      expect(tenTasks[5]!.assignedPersonId).toBeNull();
      expect(tenTasks[5]!.assignedPersonIds).toEqual([]);

      expect(tenTasks[6]!.assignedPersonId).toBe('P-000003');
      expect(tenTasks[6]!.assignedPersonIds).toEqual(['P-000003']);

      expect(tenTasks[7]!.assignedPersonId).toBe('P-000001');
      expect(tenTasks[7]!.assignedPersonIds).toEqual(['P-000001']);
      expect(tenTasks[7]!.assignedTeamId).toBe(allowedTeamId);

      expect(tenTasks[8]!.assignedPersonId).toBeNull();
      expect(tenTasks[8]!.assignedPersonIds).toEqual([]);

      expect(tenTasks[9]!.assignedPersonId).toBe('P-000002');
      expect(tenTasks[9]!.assignedPersonIds).toEqual(['P-000002']);
      expect(tenTasks[9]!.assignedTeamId).toBe(blockedOnlyTeamId);
    } finally {
      inTxSpy.mockRestore();
      nonTxSpy.mockRestore();
      mattersSpy.mockRestore();
    }
  });
});
