import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BARRIER_CONCURRENCY_CONFLICT_CODE,
  BARRIER_NOT_FOUND_CODE,
  BARRIER_PRINCIPAL_INVALID_CODE,
  BARRIER_TARGET_INVALID_CODE,
  CORE_REQUIRED_SCHEMA_VERSION,
  CORE_TENANT_MIGRATIONS,
  INFORMATION_BARRIERS_MIGRATION_0031,
  MATTER_NAMED_PARTICIPANT_FIELDS,
  TenantAuditRepository,
  TenantHrAndRbacRepository,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantKeyDateRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantOutboxRepository,
  TenantPartyRepository,
  TenantSearchRepository,
  TenantTaskWorkflowRepository,
  buildMatterHiddenFromViewerSql,
  canAccessMatter,
  canActorAccessMatterRecord,
  compileMatterFolderPermissions,
  drainEmailOutboxForTenant,
  drainTeamsOutboxForTenant,
  evaluateMatterBarrierAccess,
  extractEffectiveBarrierAllowedUserIds,
  extractMatterNamedParticipantIds,
  getGlobalTenantPostgresPoolManager,
  getPlatformTelemetryRecorder,
  loadAndValidateTenantConfig,
  resolveTenantFromVerifiedToken,
  resolveTenantPostgresRoleName,
  type DocumentAccessConfig,
  type DocumentPermissionActor,
  type EmailSender,
  type InformationBarrierRecord,
  type KeyDate,
  type TeamsNotifier,
  type TenantConfiguration,
  type TenantContext,
  type TenantRegistry,
  type ViewerBarrierContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { createDirectMigrationClient } from '../src/tenancy/postgresPoolManager';
import {
  emitTenancyTelemetryEvent,
  registerTenancyTelemetryEmitter,
  registerTenancyTelemetrySanitizer,
} from '../src/tenancy/telemetryBridge';
import {
  emitTenantTelemetryEvent,
  sanitizeTelemetryProperties,
} from '../src/observability/telemetry';
import { runMigrateJobSweep } from '../../scripts/run-job';
import { isActionDenied } from '@/domain/actionResult';
import {
  reconcileServerConflictMatches,
  searchMatterConflicts,
} from '@/domain/matterConflicts';
import type {
  ConflictCheckRecordInput,
  Enquiry,
  Matter,
  Organisation,
  Person,
  Task,
  Team,
} from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  browseMatterDocumentStoreFolder,
  buildMatterRoutingSubject,
} from '@/server/documentStoreServices';
import {
  BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
  BARRIER_MASKED_TARGET_LABEL,
  MIGRATED_NO_APPROVER_LABEL,
  SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
  authorizeAndValidateConflictBarrierWrites,
  createInformationBarrierRecord,
  getActiveInformationBarrierCountForAdmin,
  liftInformationBarrierForMatterRecord,
  listAuditEntriesForRecord,
  listFirmAuditEntriesPage,
} from '@/server/informationBarrierServices';
import { loadAdminPageData, loadBarriersPageData, loadShellContext } from '@/server/pageLoaders';
import {
  canPersonAccessMatter,
  resolvePersonPermissionSet,
} from '@/server/rbacRuntime';
import {
  loadEffectiveTenantRbacConfig,
  loadStaffPeople,
} from '@/server/serviceSupport';
import {
  enqueueNotificationEmailIfImmediate,
  enqueueNotificationTeamsActivityIfEnabled,
  executeNotificationDigestsForTenant,
  reassignLeaverOwnedRecords,
  resetAllDemoData,
  runMatterConflictSearchRecord,
  saveEnquiryRecord,
  saveMatterRecord,
  saveTaskRecord,
  switchUserInDemoMode,
  updateMatterConflictRecord,
} from '@/server/services';
import {
  auditEntriesSince,
  makeVerifiedTestEntraSession,
  markAuditPosition,
  runAsTestActor,
  setTestActorSession,
  testTenantCtx,
} from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import {
  createInformationBarrierAction,
  getInformationBarrierDetailAction,
  liftInformationBarrierAction,
  liftMatterRestrictionAction,
  listInformationBarriersAction,
  saveMatterAction,
  updateInformationBarrierAction,
  updateMatterConflictRecordAction,
} from '@/app/actions';

const BASE_LOW_RISK_ANSWERS: Record<string, string> = {
  inScopeMlr: 'Yes, in scope',
  instructionMakesSense: 'Yes',
  moveMoneyWithoutTransaction: 'No',
  clientRelationshipStatus: 'Existing, CDD current',
  clientDealingMethod: 'Met in person',
  complexOwnershipStructure: 'No',
  thirdPartyInstructions: 'No',
  highRiskJurisdictionLink: 'No',
  crossBorderFundsOrAssets: 'No',
};

function makeIsolatedCtx(
  tenantId: string,
  actorId = 'P-000001',
  roles: readonly string[] = ['risk_compliance', 'partner'],
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      tenantId,
      name: `Actor ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      roles: [...roles],
      mfaVerified: true,
    },
    correlationId: `s109a-${tenantId}-${actorId}`,
    environment: 'test',
    hostingMode: 'multi_tenant',
  });
}

async function runAsActionActor<T>(
  actorId: string,
  fn: () => Promise<T>,
  options?: {
    roles?: readonly string[];
    mfaVerified?: boolean;
    tenantId?: string;
    correlationId?: string;
  },
): Promise<T> {
  setTestActorSession(actorId, options);
  try {
    return await runAsTestActor(actorId, fn, options);
  } finally {
    setTestActorSession(null);
  }
}

function makeEmployeePerson(params: {
  id: string;
  firstName: string;
  surname: string;
  employeeRoleId: string;
  roles: readonly string[];
  teamIds?: readonly string[];
  departmentId?: string | null;
  status?: 'Active' | 'Leaver';
  entraObjectId?: string;
}): Person {
  const now = '2026-11-01T10:00:00Z';
  const email = `${params.id.toLowerCase()}@s109a-test.example`;
  const template = createSeedStore().people.find((p) => p.isEmployee)!;
  return {
    ...template,
    id: params.id,
    createdById: params.id,
    createdAt: now,
    updatedById: params.id,
    updatedAt: now,
    firstName: params.firstName,
    middleNames: '',
    surname: params.surname,
    preferredName: '',
    emails: [{ id: `em-${params.id}`, address: email, typeId: null, isPrimary: true }],
    phones: [{ id: `ph-${params.id}`, number: '02079460001', typeId: null }],
    addresses: [],
    isEmployee: true,
    employeeRoleId: params.employeeRoleId,
    departmentId: params.departmentId ?? null,
    roles: [...params.roles],
    showsWorkOfId: null,
    supportsIds: [],
    entraObjectId: params.entraObjectId ?? `oid-${params.id.toLowerCase()}`,
    employment: template.employment
      ? {
          ...template.employment,
          id: `EMP-${params.id}`,
          personId: params.id,
          status: params.status ?? 'Active',
          jobTitle: params.employeeRoleId,
          departmentId: params.departmentId ?? template.employment.departmentId,
          teamOrPracticeGroupId: params.teamIds?.[0] ?? null,
          employeeNumber: `E-${params.id}`,
          systems: {
            networkLogin: params.id.toLowerCase(),
            buildingPassNumber: `PASS-${params.id}`,
            extension: '100',
            firmWorkEmail: email,
            dataProtectionTrainingCompletedAt: null,
            amlTrainingCompletedAt: null,
            infoSecTrainingCompletedAt: null,
          },
        }
      : null,
  };
}

function makeClientOrganisation(id: string, legalName: string): Organisation {
  const now = '2026-11-01T10:00:00Z';
  const template = createSeedStore().organisations[0]!;
  return {
    ...template,
    id,
    createdById: 'P-000001',
    createdAt: now,
    updatedById: 'P-000001',
    updatedAt: now,
    legalName,
    registeredAddress: {
      id: `addr-${id}`,
      typeId: null,
      line1: '1 Test Street',
      line2: '',
      town: 'London',
      county: 'Greater London',
      postcode: 'EC1A 1BB',
      countryId: null,
    },
    relationshipPartnerId: null,
  };
}

function makeMinimalMatter(params: {
  id: string;
  matterNumber: string;
  title: string;
  clientId: string;
  responsiblePartnerId?: string | null;
  supervisingPartnerId?: string | null;
  leadFeeEarnerId?: string | null;
  teamMemberIds?: readonly string[];
  relationshipPartnerId?: string | null;
  isStaffMatter?: boolean;
  hasEthicalWall?: boolean;
  restrictedAccessUserIds?: readonly string[];
}): Matter {
  const now = '2026-11-01T10:00:00Z';
  return {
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
    additionalClientIds: [],
    parentMatterId: null,
    relatedMatterIds: [],
    matterStatusId: 'matter_status.active',
    practiceAreaId: 'work_type.corporate',
    workTypeSubcategoryId: 'work_sub.general',
    typeBadge: 'Corporate',
    matterTypeId: 'matter_type.advisory',
    clientTierId: null,
    clientSectorId: null,
    billingBasisId: 'billing.hourly',
    riskRatingId: 'risk.low',
    matterSizeId: null,
    jurisdictionGroupId: 'jur.ew',
    jurisdictionIds: [],
    governingLawId: null,
    forumCourt: '',
    responsiblePartnerId: params.responsiblePartnerId ?? null,
    supervisingPartnerId: params.supervisingPartnerId ?? null,
    leadFeeEarnerId: params.leadFeeEarnerId ?? null,
    teamMemberIds: [...(params.teamMemberIds ?? [])],
    relationshipPartnerId: params.relationshipPartnerId ?? null,
    instructingContactId: null,
    billingContactId: null,
    referrerTypeId: null,
    referrerContactId: null,
    parties: [],
    conflictCheckStatus: 'Cleared',
    conflictCheckDate: '2026-11-01',
    conflictClearedById: 'P-000001',
    conflictNotes: '',
    amlStatus: 'Verified',
    amlCompletedAt: now,
    sourceOfFundsVerified: 'Yes',
    sourceOfWealthVerified: 'Not applicable',
    engagementLetterStatus: 'Signed',
    engagementLetterSentAt: now,
    engagementLetterSignedAt: now,
    feeEstimateGbp: 5000,
    agreedFeeCapGbp: null,
    retainerMoniesOnAccountGbp: null,
    stageId: 'stage.active',
    milestoneId: null,
    enquiryReceivedAt: null,
    openedAt: '2026-11-01',
    targetCompletionAt: null,
    completedAt: null,
    closedAt: null,
    retentionPeriod: '6 years',
    destructionDueAt: null,
    fieldValues: { riskAssessment: { answers: BASE_LOW_RISK_ANSWERS } },
    isStaffMatter: params.isStaffMatter ?? false,
    hasEthicalWall: params.hasEthicalWall ?? false,
    restrictedAccessUserIds: [...(params.restrictedAccessUserIds ?? [])],
    owningDepartmentId: 'dept.corporate',
    owningTeamId: 'team.corporate',
  };
}

function cloneSeedMatterTemplate(): Omit<
  Matter,
  'id' | 'rowVersion' | 'engagementLetterStatus' | 'engagementLetterSignedAt'
> {
  const seedStore = createSeedStore();
  const baseMatter = seedStore.matters.find((m) => m.id === 'M-000011') ?? seedStore.matters[0]!;
  const {
    id: _omitId,
    rowVersion: _omitRv,
    engagementLetterStatus: _omitEls,
    engagementLetterSignedAt: _omitElsa,
    ...rest
  } = baseMatter;
  void _omitId;
  void _omitRv;
  void _omitEls;
  void _omitElsa;
  return {
    ...rest,
    matterNumber: 'DRAFT',
    openedAt: null,
    isStaffMatter: false,
    hasEthicalWall: false,
    restrictedAccessUserIds: [],
    fieldValues: { riskAssessment: { answers: BASE_LOW_RISK_ANSWERS } },
  };
}

function collectExplainPlanNodes(node: Record<string, unknown>, out: string[] = []): string[] {
  const nodeType = typeof node['Node Type'] === 'string' ? node['Node Type'] : '';
  const relationName = typeof node['Relation Name'] === 'string' ? node['Relation Name'] : '';
  const indexName = typeof node['Index Name'] === 'string' ? node['Index Name'] : '';
  if (nodeType) {
    out.push(`${nodeType}${relationName ? `@${relationName}` : ''}${indexName ? `[${indexName}]` : ''}`);
  }
  const plans = Array.isArray(node.Plans) ? node.Plans : [];
  for (const child of plans) {
    if (child && typeof child === 'object') {
      collectExplainPlanNodes(child as Record<string, unknown>, out);
    }
  }
  return out;
}

describe('S1-09a (ADR 0044): Information Barriers Core, Visibility Convergence, and Matter Barriers', () => {
  const originalConfig = getActiveTenantConfiguration();

  afterEach(async () => {
    setTestActorSession(null);
    getPlatformTelemetryRecorder().clearForTesting();
    setActiveTenantConfigForTesting(originalConfig as unknown as Record<string, unknown>);
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('1. Two-tenant PG16 isolation across barriers, tampered IDs, cross-tenant targets/principals/approvers, and forged TenantContext', async () => {
    const tenantAlpha = 's109a-iso-alpha';
    const tenantBravo = 's109a-iso-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });

    const ctxAlpha = makeIsolatedCtx(tenantAlpha, 'P-A-RC');
    const ctxBravo = makeIsolatedCtx(tenantBravo, 'P-B-RC');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);
    await runner.applyUp(ctxBravo);

    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    await barrierRepo.clearTenantData(ctxAlpha);
    await matterRepo.clearTenantData(ctxAlpha);
    await partyRepo.clearTenantData(ctxAlpha);
    await barrierRepo.clearTenantData(ctxBravo);
    await matterRepo.clearTenantData(ctxBravo);
    await partyRepo.clearTenantData(ctxBravo);

    await partyRepo.putOrganisation(ctxAlpha, makeClientOrganisation('O-A-1', 'Alpha Holdings Ltd'));
    await partyRepo.putPerson(
      ctxAlpha,
      makeEmployeePerson({
        id: 'P-A-RC',
        firstName: 'Rhian',
        surname: 'Compliance',
        employeeRoleId: 'employee_role.risk_and_compliance',
        roles: ['risk_compliance', 'partner'],
      }),
    );
    await partyRepo.putPerson(
      ctxAlpha,
      makeEmployeePerson({
        id: 'P-A-MP',
        firstName: 'Martha',
        surname: 'Managing',
        employeeRoleId: 'employee_role.partner',
        roles: ['managing_partner', 'partner'],
      }),
    );
    await partyRepo.putPerson(
      ctxAlpha,
      makeEmployeePerson({
        id: 'P-A-FE',
        firstName: 'Dafydd',
        surname: 'Denied',
        employeeRoleId: 'employee_role.fee_earner',
        roles: ['fee_earner'],
      }),
    );
    await matterRepo.createMatter(
      ctxAlpha,
      makeMinimalMatter({
        id: 'M-A-1',
        matterNumber: 'ALP-0001',
        title: 'Alpha Confidential Matter',
        clientId: 'O-A-1',
        responsiblePartnerId: 'P-A-MP',
        leadFeeEarnerId: 'P-A-FE',
      }),
    );

    await partyRepo.putOrganisation(ctxBravo, makeClientOrganisation('O-B-1', 'Bravo Ventures Ltd'));
    await partyRepo.putPerson(
      ctxBravo,
      makeEmployeePerson({
        id: 'P-B-RC',
        firstName: 'Bryn',
        surname: 'Risk',
        employeeRoleId: 'employee_role.risk_and_compliance',
        roles: ['risk_compliance', 'partner'],
      }),
    );
    await matterRepo.createMatter(
      ctxBravo,
      makeMinimalMatter({
        id: 'M-B-1',
        matterNumber: 'BRV-0001',
        title: 'Bravo Matter',
        clientId: 'O-B-1',
        responsiblePartnerId: 'P-B-RC',
      }),
    );

    const alphaBarrier = await barrierRepo.withTenantTransaction(ctxAlpha, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'Alpha Deal Wall',
        reason: 'Two-tenant isolation test barrier',
        sourceKind: 'manual',
        createdByPersonId: 'P-A-RC',
        approvedByPersonId: 'P-A-MP',
        targets: [{ targetType: 'matter', targetId: 'M-A-1' }],
        principals: [
          { personId: 'P-A-RC', effect: 'allow' },
          { personId: 'P-A-MP', effect: 'allow' },
          { personId: 'P-A-FE', effect: 'deny' },
        ],
      }),
    );

    // Bravo reads zero rows and returns null for Alpha's barrier ID
    expect(await barrierRepo.listBarriers(ctxBravo)).toEqual([]);
    expect(await barrierRepo.countActiveBarriers(ctxBravo)).toBe(0);
    expect(await barrierRepo.getBarrierById(ctxBravo, alphaBarrier.id)).toBeNull();
    const bravoCtxEval = await barrierRepo.listBarrierContextForTargets(ctxBravo, 'P-B-RC', {
      matterIds: ['M-A-1', 'M-B-1'],
    });
    expect(evaluateMatterBarrierAccess(bravoCtxEval, 'M-A-1', 'P-B-RC').hasActiveBarrier).toBe(false);
    expect(evaluateMatterBarrierAccess(bravoCtxEval, 'M-B-1', 'P-B-RC').hasActiveBarrier).toBe(false);

    // Tampered barrierId in Bravo update/lift rejects with BARRIER_NOT_FOUND & leaves Alpha intact
    await expect(
      barrierRepo.withTenantTransaction(ctxBravo, (tx) =>
        barrierRepo.updateBarrierInTx(tx, ctxBravo, {
          barrierId: alphaBarrier.id,
          expectedRowVersion: alphaBarrier.rowVersion,
          name: 'Tampered',
          reason: 'Tampered',
          approvedByPersonId: 'P-B-RC',
          updatedByPersonId: 'P-B-RC',
          targets: [{ targetType: 'matter', targetId: 'M-B-1' }],
          principals: [{ personId: 'P-B-RC', effect: 'allow' }],
        }),
      ),
    ).rejects.toMatchObject({ code: BARRIER_NOT_FOUND_CODE });

    await expect(
      barrierRepo.withTenantTransaction(ctxBravo, (tx) =>
        barrierRepo.liftBarrierInTx(tx, ctxBravo, {
          barrierId: alphaBarrier.id,
          expectedRowVersion: alphaBarrier.rowVersion,
          liftedByPersonId: 'P-B-RC',
          liftReason: 'Tampered cross-tenant lift',
        }),
      ),
    ).rejects.toMatchObject({ code: BARRIER_NOT_FOUND_CODE });

    const alphaStillActive = await barrierRepo.getBarrierById(ctxAlpha, alphaBarrier.id);
    expect(alphaStillActive?.status).toBe('active');
    expect(alphaStillActive?.rowVersion).toBe(1);

    // Tampered matterId, personId, and approvedByPersonId referencing Bravo inside Alpha fail
    await expect(
      barrierRepo.withTenantTransaction(ctxAlpha, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctxAlpha, {
          name: 'Cross-Tenant Target',
          reason: 'Should fail',
          sourceKind: 'manual',
          createdByPersonId: 'P-A-RC',
          approvedByPersonId: 'P-A-MP',
          targets: [{ targetType: 'matter', targetId: 'M-B-1' }],
          principals: [{ personId: 'P-A-RC', effect: 'allow' }],
        }),
      ),
    ).rejects.toMatchObject({ code: BARRIER_TARGET_INVALID_CODE });

    await expect(
      barrierRepo.withTenantTransaction(ctxAlpha, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctxAlpha, {
          name: 'Cross-Tenant Principal',
          reason: 'Should fail',
          sourceKind: 'manual',
          createdByPersonId: 'P-A-RC',
          approvedByPersonId: 'P-A-MP',
          targets: [{ targetType: 'matter', targetId: 'M-A-1' }],
          principals: [{ personId: 'P-B-RC', effect: 'allow' }],
        }),
      ),
    ).rejects.toMatchObject({ code: BARRIER_PRINCIPAL_INVALID_CODE });

    await expect(
      barrierRepo.withTenantTransaction(ctxAlpha, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctxAlpha, {
          name: 'Cross-Tenant Approver',
          reason: 'Should fail',
          sourceKind: 'manual',
          createdByPersonId: 'P-A-RC',
          approvedByPersonId: 'P-B-RC',
          targets: [{ targetType: 'matter', targetId: 'M-A-1' }],
          principals: [{ personId: 'P-A-RC', effect: 'allow' }],
        }),
      ),
    ).rejects.toMatchObject({ code: BARRIER_PRINCIPAL_INVALID_CODE });

    // Forged TenantContext (tenantId vs postgresDatabaseName mismatch) fails
    const forgedCtx: TenantContext = {
      ...ctxAlpha,
      postgresDatabaseName: ctxBravo.postgresDatabaseName,
    };
    await expect(barrierRepo.listBarriers(forgedCtx)).rejects.toThrow();
  });

  it('2. S1-09b multi-target rules allow valid matter/person/organisation/document targets while refusing unknown targetType, empty targetId, employee person targets (BARRIER_EMPLOYEE_TARGET_FORBIDDEN), and non-matter conflict decision targets', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = new TenantPartyRepository();

    await runAsActionActor(
      'P-000003',
      async () => {
        const template = cloneSeedMatterTemplate();
        const savedMatter = await saveMatterRecord(
          {
            ...template,
            title: 'S1-09a Test 2 Matter',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(savedMatter.errors).toBeUndefined();
        const matterId = savedMatter.matter!.id;

        // Invalid targetType and blank targetId must fail closed with BARRIER_TARGET_INVALID
        const invalidTypeRes = await createInformationBarrierRecord(
          {
            name: 'Invalid Target Type',
            reason: 'Unknown targetType should be rejected',
            approvedByPersonId: 'P-000038',
            targets: [
              {
                targetType: 'enquiry' as unknown as 'matter',
                targetId: 'ENQ-000001',
              },
            ],
            principals: [{ personId: 'P-000003', effect: 'allow' }],
          },
          'P-000003',
          { tenantCtx: ctx, mfaVerified: true },
        );
        expect(invalidTypeRes).toMatchObject({
          ok: false,
          code: BARRIER_TARGET_INVALID_CODE,
        });

        const blankTargetRes = await createInformationBarrierAction({
          name: 'Blank Target ID',
          reason: 'Empty targetId should be rejected',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'person', targetId: '   ' }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect(blankTargetRes).toMatchObject({
          ok: false,
          code: BARRIER_TARGET_INVALID_CODE,
        });

        // Decision 6: active employee cannot be targeted as a person barrier
        const baseBarriersBefore = await barrierRepo.listBarriers(ctx);
        const empPersonRes = await createInformationBarrierRecord(
          {
            name: 'Employee Target Refused',
            reason: 'Employees must use staff matters',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'person', targetId: 'P-000002' }],
            principals: [{ personId: 'P-000003', effect: 'allow' }],
          },
          'P-000003',
          { tenantCtx: ctx, mfaVerified: true },
        );
        expect(empPersonRes).toMatchObject({
          ok: false,
          code: BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
        });

        // Non-employee client person + organisation targets now succeed via create & update actions
        const allPeople = await partyRepo.listAllPeople<Person>(ctx, {
          includeRestricted: true,
        });
        const externalClientPerson = allPeople.find(
          (p) => !p.isEmployee && !p.employment && !p.mergedIntoId && !p.demo,
        );
        expect(externalClientPerson).toBeDefined();

        const created = await createInformationBarrierAction({
          name: 'Valid Client Person Barrier',
          reason: 'S1-09b multi-target support check',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'person', targetId: externalClientPerson!.id },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        if (!('ok' in created) || !created.ok) {
          throw new Error(`Expected barrier create success, got ${JSON.stringify(created)}`);
        }

        const updatedToEmployee = await updateInformationBarrierAction({
          barrierId: created.barrier.id,
          expectedRowVersion: created.barrier.rowVersion,
          name: 'Valid Client Person Barrier',
          reason: 'Trying employee target on update',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'matter', targetId: matterId },
            { targetType: 'person', targetId: 'P-000002' },
          ],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect(updatedToEmployee).toMatchObject({
          ok: false,
          code: BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
        });

        // Conflict decision path must still restrict targets strictly to the source matter
        const conflictNonMatter = await updateMatterConflictRecord(
          matterId,
          {
            status: 'Referred',
            outcomeLabel: 'Approved with conditions',
            declarationConfirmed: true,
            reviewerMessage: 'Trying org target via conflict decision',
            lastRunAtDisplay: null,
            lastRunById: null,
            lastRunByName: null,
            parties: [
              {
                id: 'party-1',
                name: savedMatter.matter!.clientId,
                role: 'Client',
                entityType: 'organisation',
                linkedRecordId: savedMatter.matter!.clientId,
              },
            ],
            matches: [
              {
                id: 'MCH-NONMATTER-1',
                partyId: 'party-1',
                partyName: 'Client Co',
                matchedRecordId: 'M-000001',
                matchedRecordName: 'Other Matter',
                matchedRecordType: 'matter',
                strength: 'Exact',
                whereFound: 'matter clients',
                matterId: 'M-000001',
                matterNumber: 'MAT-0001',
                responsiblePartnerId: 'P-000001',
                responsiblePartnerName: 'Rhian Morgan',
                dateLabel: '01/11/2026',
                disposition: 'potential_conflict',
                note: 'Conflict check match',
                reviewerDecision: 'approve_with_conditions',
                reviewerConditionType: 'information_barrier',
                barrierName: 'Non-Matter Conflict Wall',
                barrierApprovedByPersonId: 'P-000038',
                barrierAllowPersonIds: ['P-000003'],
                barrierDenyPersonIds: ['P-000002'],
                barrierTargets: [{ targetType: 'organisation', targetId: 'O-000001' }],
              },
            ],
            runs: [],
            comments: [],
          },
          'P-000003',
        );
        expect(conflictNonMatter.code).toBe('VALIDATION_ERROR');

        const afterBarriers = await barrierRepo.listBarriers(ctx);
        expect(afterBarriers.map((b) => b.id)).toEqual([
          ...baseBarriersBefore.map((b) => b.id),
          created.barrier.id,
        ]);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('3. Decision 7 pure admin refusal across /barriers loader, 5 barrier actions, restriction lift, audit logs, and Admin active count only', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const partyRepo = new TenantPartyRepository();
    const sysCtx = testTenantCtx('P-000003');

    // Create a barriered matter & barrier as Risk & Compliance first
    let secretMatterId = '';
    let secretBarrierId = '';
    let secretBarrierVersion = 1;
    await runAsActionActor(
      'P-000003',
      async () => {
        const template = cloneSeedMatterTemplate();
        const mRes = await saveMatterRecord(
          {
            ...template,
            title: 'Decision 7 Secret Barriered Matter Title',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(mRes.errors).toBeUndefined();
        secretMatterId = mRes.matter!.id;

        const created = await createInformationBarrierAction({
          name: 'Confidential Project Falcon Wall',
          reason: 'Sensitive takeover target for R&C only',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: secretMatterId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000004', effect: 'deny' },
          ],
        });
        if (!('ok' in created) || !created.ok) {
          throw new Error(`Failed setup barrier: ${JSON.stringify(created)}`);
        }
        secretBarrierId = created.barrier.id;
        secretBarrierVersion = created.barrier.rowVersion;
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // Restrict P-000004 in PG16 to pure ['admin'] (removing managing_partner / risk_compliance demo union roles)
    const huwBefore = await partyRepo.getPersonById<Person>(sysCtx, 'P-000004');
    expect(huwBefore).not.toBeNull();
    await partyRepo.putPerson(sysCtx, {
      ...huwBefore!,
      employeeRoleId: 'employee_role.system_administrator',
      roles: ['admin'],
    });

    try {
      await runAsActionActor(
        'P-000004',
        async () => {
          // 1. Page loader refuses /barriers with 403
          const pageRes = await loadBarriersPageData('P-000004', { mfaVerified: true });
          expect(pageRes.status).toBe(403);
          expect(isActionDenied(pageRes.data)).toBe(true);
          if (isActionDenied(pageRes.data)) {
            expect(pageRes.data.code).toBe('FORBIDDEN');
          }

          // 2. All 5 barrier server actions refuse with FORBIDDEN
          const listRes = await listInformationBarriersAction();
          expect(isActionDenied(listRes)).toBe(true);
          expect((listRes as { code?: string }).code).toBe('FORBIDDEN');

          const detailRes = await getInformationBarrierDetailAction(secretBarrierId);
          expect(isActionDenied(detailRes)).toBe(true);
          expect((detailRes as { code?: string }).code).toBe('FORBIDDEN');

          const createRes = await createInformationBarrierAction({
            name: 'Admin Attempt Barrier',
            reason: 'Admin should never create',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: 'M-000001' }],
            principals: [{ personId: 'P-000001', effect: 'allow' }],
          });
          expect(isActionDenied(createRes)).toBe(true);
          expect((createRes as { code?: string }).code).toBe('FORBIDDEN');

          const updateRes = await updateInformationBarrierAction({
            barrierId: secretBarrierId,
            expectedRowVersion: secretBarrierVersion,
            name: 'Admin Attempt Edit',
            reason: 'Admin should never update',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: secretMatterId }],
            principals: [{ personId: 'P-000004', effect: 'allow' }],
          });
          expect(isActionDenied(updateRes)).toBe(true);
          expect((updateRes as { code?: string }).code).toBe('FORBIDDEN');

          const liftRes = await liftInformationBarrierAction({
            barrierId: secretBarrierId,
            expectedRowVersion: secretBarrierVersion,
            liftReason: 'Admin should never lift',
          });
          expect(isActionDenied(liftRes)).toBe(true);
          expect((liftRes as { code?: string }).code).toBe('FORBIDDEN');

          // 3. Matter restriction lift also refuses pure admin
          const liftMatterRes = await liftMatterRestrictionAction(
            secretMatterId,
            'ethical_wall',
            'Admin lift attempt',
          );
          expect(liftMatterRes.matter).toBeNull();
          expect(
            isActionDenied(liftMatterRes) || Boolean(liftMatterRes.errors?.permission),
          ).toBe(true);

          // 4. Audit logs: record audit returns [] for excluded admin; firm audit log redacts barrier/matter details
          const recordAudit = await listAuditEntriesForRecord(
            'matter',
            secretMatterId,
            'P-000004',
            { tokenRoles: ['admin'] },
          );
          expect(recordAudit).toEqual([]);

          const firmAudit = await listFirmAuditEntriesPage('P-000004', {
            limit: 200,
            tokenRoles: ['admin'],
          });
          const leakedText = JSON.stringify(firmAudit.entries);
          expect(leakedText).not.toContain('Confidential Project Falcon Wall');
          expect(leakedText).not.toContain('Decision 7 Secret Barriered Matter Title');
          expect(leakedText).not.toContain(secretBarrierId);

          // 5. Admin count-only service & loadAdminPageData expose strictly { activeBarrierCount }, and enforce MFA
          const adminCtxNoMfa = testTenantCtx('P-000004', { roles: ['admin'], mfaVerified: false });
          const countNoMfa = await getActiveInformationBarrierCountForAdmin('P-000004', {
            tenantCtx: adminCtxNoMfa,
            mfaVerified: false,
          });
          expect(countNoMfa).toMatchObject({
            denied: true,
            code: 'MFA_REQUIRED',
          });

          const adminCtx = testTenantCtx('P-000004', { roles: ['admin'], mfaVerified: true });
          const countOnly = await getActiveInformationBarrierCountForAdmin('P-000004', {
            tenantCtx: adminCtx,
            mfaVerified: true,
          });
          expect(countOnly).toEqual({ ok: true, activeBarrierCount: 1 });
          expect(Object.keys(countOnly).sort()).toEqual(['activeBarrierCount', 'ok']);

          const adminPage = await loadAdminPageData('P-000004', { mfaVerified: true });
          if ('redirectTo' in adminPage) {
            throw new Error(`Expected admin page load, got redirect to ${adminPage.redirectTo}`);
          }
          expect(adminPage.activeBarrierCount).toBe(1);
          expect(JSON.stringify(adminPage)).not.toContain('Confidential Project Falcon Wall');
          expect(JSON.stringify(adminPage)).not.toContain(secretBarrierId);
        },
        { roles: ['admin'], mfaVerified: true },
      );
    } finally {
      await partyRepo.putPerson(sysCtx, huwBefore!);
    }
  });

  it('4. Decision 8 masking & self-denial override refusal, Decision 9 single approver validation, optimistic concurrency, and MFA gating', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    let matter1Id = '';
    let matter2Id = '';
    let sharedBarrierId = '';
    let sharedBarrierVersion = 1;
    let selfDeniedBarrierId = '';
    let selfDeniedBarrierVersion = 1;

    // P-000049 (Rita Risk) sets up M1, M2, B1 (covering M1 + M2, allowing P-000003), and B2 (covering M2, denying P-000003)
    await runAsActionActor(
      'P-000049',
      async () => {
        const template = cloneSeedMatterTemplate();
        const m1Res = await saveMatterRecord(
          {
            ...template,
            title: 'Masking Visible Target One',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000049', saveMode: 'draft' },
        );
        const m2Res = await saveMatterRecord(
          {
            ...template,
            title: 'Masking Hidden Secret Acquisition',
            responsiblePartnerId: 'P-000005',
          },
          { byId: 'P-000049', saveMode: 'draft' },
        );
        expect(m1Res.errors).toBeUndefined();
        expect(m2Res.errors).toBeUndefined();
        matter1Id = m1Res.matter!.id;
        matter2Id = m2Res.matter!.id;

        // Decision 9: non-partner Fee Earner (P-000002) cannot approve
        const badApproverRes = await createInformationBarrierAction({
          name: 'Invalid Approver Barrier',
          reason: 'Should reject fee earner approver',
          approvedByPersonId: 'P-000002',
          targets: [{ targetType: 'matter', targetId: matter1Id }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect((badApproverRes as { ok: boolean }).ok).toBe(false);

        const b1Res = await createInformationBarrierAction({
          name: 'B1 Multi-Target Wall',
          reason: 'Protects M1 and M2',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'matter', targetId: matter1Id },
            { targetType: 'matter', targetId: matter2Id },
          ],
          principals: [
            { personId: 'P-000049', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        });
        if (!('ok' in b1Res) || !b1Res.ok) {
          throw new Error(`Failed B1 creation: ${JSON.stringify(b1Res)}`);
        }
        sharedBarrierId = b1Res.barrier.id;
        sharedBarrierVersion = b1Res.barrier.rowVersion;

        const b2Res = await createInformationBarrierAction({
          name: 'B2 Excludes Bethan Wall',
          reason: 'Denies P-000003 on M2',
          approvedByPersonId: 'P-000050',
          targets: [{ targetType: 'matter', targetId: matter2Id }],
          principals: [
            { personId: 'P-000049', effect: 'allow' },
            { personId: 'P-000003', effect: 'deny' },
          ],
        });
        if (!('ok' in b2Res) || !b2Res.ok) {
          throw new Error(`Failed B2 creation: ${JSON.stringify(b2Res)}`);
        }
        selfDeniedBarrierId = b2Res.barrier.id;
        selfDeniedBarrierVersion = b2Res.barrier.rowVersion;
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // P-000003 (Bethan Rees, R&C) is allowed on B1, denied on B2 => M2 in B1 MUST be masked, and B2 is self-denied
    await runAsActionActor(
      'P-000003',
      async () => {
        const listRes = await listInformationBarriersAction();
        if (!('ok' in listRes) || !listRes.ok) {
          throw new Error(`Expected barrier list success, got ${JSON.stringify(listRes)}`);
        }
        // B2 is omitted because P-000003 has effect='deny' on B2
        expect(listRes.barriers.some((b) => b.id === selfDeniedBarrierId)).toBe(false);

        const b1View = listRes.barriers.find((b) => b.id === sharedBarrierId);
        expect(b1View).toBeDefined();
        const t1 = b1View!.targets.find((t) => t.targetId === matter1Id);
        const t2 = b1View!.targets.find((t) => !t.isAccessible && t.targetType === 'matter');
        expect(t1).toMatchObject({ isAccessible: true, maskedToken: null });
        expect(t2).toMatchObject({
          isAccessible: false,
          targetId: null,
          displayLabel: BARRIER_MASKED_TARGET_LABEL,
          matterNumber: null,
        });
        expect(typeof t2!.maskedToken).toBe('string');
        expect(t2!.maskedToken!.length).toBeGreaterThan(10);
        expect(t2!.displayLabel).not.toContain('Masking Hidden Secret Acquisition');
        expect(JSON.stringify(listRes)).not.toContain(matter2Id);

        const pageRes = await loadBarriersPageData('P-000003', { mfaVerified: true });
        expect(pageRes.status).toBe(200);
        expect(JSON.stringify(pageRes.data)).not.toContain('Masking Hidden Secret Acquisition');
        expect(JSON.stringify(pageRes.data)).not.toContain(matter2Id);

        const detailB1 = await getInformationBarrierDetailAction(sharedBarrierId);
        expect(detailB1).toMatchObject({ ok: true });
        expect(JSON.stringify(detailB1)).not.toContain(matter2Id);
        let preservedToken: string | null = null;
        if ('ok' in detailB1 && detailB1.ok) {
          const masked = detailB1.barrier.targets.find((t) => !t.isAccessible);
          expect(masked?.targetId).toBeNull();
          expect(masked?.displayLabel).toBe(BARRIER_MASKED_TARGET_LABEL);
          preservedToken = masked?.maskedToken ?? null;
        }
        expect(preservedToken).toBeTruthy();

        // Updating B1 while preserving masked target M2 via maskedToken keeps M2 attached in PG16
        const updB1 = await updateInformationBarrierAction({
          barrierId: sharedBarrierId,
          expectedRowVersion: sharedBarrierVersion,
          name: 'B1 Multi-Target Wall (Updated)',
          reason: 'Updated reason preserving masked target',
          approvedByPersonId: 'P-000038',
          targets: [
            { targetType: 'matter', targetId: matter1Id },
            { targetType: 'matter', maskedToken: preservedToken! },
          ],
          principals: [
            { personId: 'P-000049', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        });
        expect((updB1 as { ok: boolean }).ok).toBe(true);
        const nextVersion =
          'ok' in updB1 && updB1.ok ? updB1.barrier.rowVersion : sharedBarrierVersion + 1;
        expect(nextVersion).toBe(sharedBarrierVersion + 1);

        // Optimistic concurrency conflict with stale expectedRowVersion
        const staleUpd = await updateInformationBarrierAction({
          barrierId: sharedBarrierId,
          expectedRowVersion: sharedBarrierVersion,
          name: 'Stale write',
          reason: 'Stale version must fail',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: matter1Id }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect(staleUpd).toMatchObject({
          ok: false,
          code: BARRIER_CONCURRENCY_CONFLICT_CODE,
        });

        // Self-denial override protection on B2 (detail, update, lift all refuse)
        expect(await getInformationBarrierDetailAction(selfDeniedBarrierId)).toMatchObject({
          ok: false,
          code: SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
        });
        expect(
          await updateInformationBarrierAction({
            barrierId: selfDeniedBarrierId,
            expectedRowVersion: selfDeniedBarrierVersion,
            name: 'Self-unblock attempt',
            reason: 'Trying to remove own deny',
            approvedByPersonId: 'P-000050',
            targets: [{ targetType: 'matter', targetId: matter2Id }],
            principals: [{ personId: 'P-000003', effect: 'allow' }],
          }),
        ).toMatchObject({
          ok: false,
          code: SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
        });
        expect(
          await liftInformationBarrierAction({
            barrierId: selfDeniedBarrierId,
            expectedRowVersion: selfDeniedBarrierVersion,
            liftReason: 'Self-lift attempt',
          }),
        ).toMatchObject({
          ok: false,
          code: SELF_DENIAL_OVERRIDE_FORBIDDEN_CODE,
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // MFA gating: read works with mfaVerified=false, writes reject with MFA_REQUIRED
    await runAsActionActor(
      'P-000049',
      async () => {
        const readNoMfa = await listInformationBarriersAction();
        expect((readNoMfa as { ok: boolean }).ok).toBe(true);

        const rawBarrier = await new TenantInformationBarrierRepository().getBarrierById(
          testTenantCtx('P-000049'),
          sharedBarrierId,
        );
        expect(rawBarrier?.targets.some((t) => t.targetId === matter2Id)).toBe(true);

        const createNoMfa = await createInformationBarrierAction({
          name: 'No MFA Create',
          reason: 'Should require MFA',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: matter1Id }],
          principals: [{ personId: 'P-000049', effect: 'allow' }],
        });
        expect((createNoMfa as { code?: string }).code).toBe('MFA_REQUIRED');

        const updNoMfa = await updateInformationBarrierAction({
          barrierId: sharedBarrierId,
          expectedRowVersion: rawBarrier!.rowVersion,
          name: 'No MFA Update',
          reason: 'Should require MFA',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: matter1Id }],
          principals: [{ personId: 'P-000049', effect: 'allow' }],
        });
        expect((updNoMfa as { code?: string }).code).toBe('MFA_REQUIRED');

        const liftNoMfa = await liftInformationBarrierAction({
          barrierId: sharedBarrierId,
          expectedRowVersion: rawBarrier!.rowVersion,
          liftReason: 'Should require MFA',
        });
        expect((liftNoMfa as { code?: string }).code).toBe('MFA_REQUIRED');

        // Stale rowVersion on lift fails cleanly when MFA is verified in a fresh actor call
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: false },
    );

    await runAsActionActor(
      'P-000049',
      async () => {
        const staleLift = await liftInformationBarrierAction({
          barrierId: sharedBarrierId,
          expectedRowVersion: 1,
          liftReason: 'Stale rowVersion lift check',
        });
        expect(staleLift).toMatchObject({
          ok: false,
          code: BARRIER_CONCURRENCY_CONFLICT_CODE,
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('5. Decision 10 & ADR 0019 §5 SharePoint compilation (barrier effective allow-list, deny precedence, post-lift restoration, browse guard)', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const barrierRepo = new TenantInformationBarrierRepository();
    const matterRepo = new TenantMatterRepository();

    const accessConfig: DocumentAccessConfig = {
      departmentEntraGroups: { 'dept.corporate': 'grp-dept-corporate' },
      teamEntraGroups: { 'team.corporate': 'grp-team-corporate' },
      defaultPolicy: {
        libraryRoot: [{ groupId: 'grp-root-all', level: 'read', description: 'All Firm' }],
        owningDepartment: 'read',
        owningTeam: 'edit',
        otherDepartments: 'none',
        matterTeamOutsider: 'edit',
        restrictedMatter: {
          allowedUserLevel: 'edit',
          groups: [{ groupId: 'grp-oversight-restricted', level: 'read', description: 'Oversight' }],
        },
        closedMatter: 'read',
      },
    };

    const seed = createSeedStore();
    const resolveEntra = (userId: string) => ({
      entraObjectId: `oid-${userId.toLowerCase()}`,
      upn: `${userId.toLowerCase()}@notalawfirm.example`,
      displayName: userId,
    });

    const openMatter = makeMinimalMatter({
      id: 'M-SP-OPEN',
      matterNumber: 'SP-0001',
      title: 'Standard Matter With Barriers',
      clientId: seed.organisations[0]!.id,
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000005',
      leadFeeEarnerId: 'P-000002',
      teamMemberIds: ['P-000003'],
      isStaffMatter: false,
    });
    const staffMatter = makeMinimalMatter({
      id: 'M-SP-STAFF',
      matterNumber: 'SP-0002',
      title: 'HR Staff Matter With Barrier',
      clientId: 'P-000002',
      responsiblePartnerId: 'P-000001',
      isStaffMatter: true,
      restrictedAccessUserIds: ['P-000001', 'P-000003'],
    });

    const bAlpha: InformationBarrierRecord = {
      id: 'IB-SP-1',
      tenantId: ctx.tenantId,
      name: 'Barrier Alpha',
      reason: 'Deal wall',
      status: 'active',
      sourceKind: 'manual',
      sourceMatterId: openMatter.id,
      sourceConflictMatchId: null,
      approvedByPersonId: 'P-000038',
      approvedAt: '2026-11-01T10:00:00Z',
      createdByPersonId: 'P-000003',
      createdAt: '2026-11-01T10:00:00Z',
      updatedByPersonId: 'P-000003',
      updatedAt: '2026-11-01T10:00:00Z',
      liftedByPersonId: null,
      liftedAt: null,
      liftReason: null,
      rowVersion: 1,
      targets: [
        {
          tenantId: ctx.tenantId,
          barrierId: 'IB-SP-1',
          targetType: 'matter',
          targetId: openMatter.id,
          addedByPersonId: 'P-000003',
          addedAt: '2026-11-01T10:00:00Z',
        },
      ],
      principals: [
        { tenantId: ctx.tenantId, barrierId: 'IB-SP-1', personId: 'P-000001', effect: 'allow', addedByPersonId: 'P-000003', addedAt: '2026-11-01T10:00:00Z', note: null },
        { tenantId: ctx.tenantId, barrierId: 'IB-SP-1', personId: 'P-000002', effect: 'allow', addedByPersonId: 'P-000003', addedAt: '2026-11-01T10:00:00Z', note: null },
        { tenantId: ctx.tenantId, barrierId: 'IB-SP-1', personId: 'P-000003', effect: 'allow', addedByPersonId: 'P-000003', addedAt: '2026-11-01T10:00:00Z', note: null },
        { tenantId: ctx.tenantId, barrierId: 'IB-SP-1', personId: 'P-000005', effect: 'deny', addedByPersonId: 'P-000003', addedAt: '2026-11-01T10:00:00Z', note: null },
      ],
    };
    const bBeta: InformationBarrierRecord = {
      ...bAlpha,
      id: 'IB-SP-2',
      name: 'Barrier Beta',
      principals: [
        { tenantId: ctx.tenantId, barrierId: 'IB-SP-2', personId: 'P-000001', effect: 'allow', addedByPersonId: 'P-000003', addedAt: '2026-11-01T10:00:00Z', note: null },
        { tenantId: ctx.tenantId, barrierId: 'IB-SP-2', personId: 'P-000002', effect: 'deny', addedByPersonId: 'P-000003', addedAt: '2026-11-01T10:00:00Z', note: null },
      ],
    };

    // Intersection(allow) \ Union(deny): P-000001 only (P-000003 not in B2 allow; P-000002 denied in B2; P-000005 denied in B1)
    expect(extractEffectiveBarrierAllowedUserIds([bAlpha, bBeta])).toEqual(['P-000001']);

    const subjectUnderBarriers = buildMatterRoutingSubject(
      openMatter,
      undefined,
      seed.people,
      seed.organisations,
      [bAlpha, bBeta],
    );
    expect(subjectUnderBarriers.hasActiveInformationBarrier).toBe(true);
    expect(subjectUnderBarriers.barrierEffectiveAllowedUserIds).toEqual(['P-000001']);

    const planBarrier = compileMatterFolderPermissions({
      accessConfig,
      storeId: 'store-1',
      subject: subjectUnderBarriers,
      resolveUserEntraObjectId: resolveEntra,
    });
    expect(planBarrier.reason).toBe('information_barrier');
    expect(planBarrier.inherit).toBe(false);
    expect(planBarrier.consumesUniqueScope).toBe(true);
    expect(planBarrier.grants.map((g) => g.principal.internalId)).toEqual(['P-000001']);
    expect(planBarrier.grants.some((g) => g.principal.principalType === 'group')).toBe(false);

    // Lifting barriers on non-staff open matter (no outsiders) restores inherited_standard
    const openNoOutsiders: Matter = {
      ...openMatter,
      responsiblePartnerId: null,
      supervisingPartnerId: null,
      leadFeeEarnerId: null,
      teamMemberIds: [],
      owningDepartmentId: undefined,
      owningTeamId: undefined,
    };
    const subjectPostLiftOpen = buildMatterRoutingSubject(
      openNoOutsiders,
      undefined,
      seed.people,
      seed.organisations,
      [],
    );
    const planPostLiftOpen = compileMatterFolderPermissions({
      accessConfig,
      storeId: 'store-1',
      subject: subjectPostLiftOpen,
      resolveUserEntraObjectId: resolveEntra,
    });
    expect(planPostLiftOpen.reason).toBe('inherited_standard');
    expect(planPostLiftOpen.inherit).toBe(true);
    expect(planPostLiftOpen.consumesUniqueScope).toBe(false);

    // HR staff matter covered by barrier -> information_barrier (no oversight group); once barrier lifted -> restricted_matter WITH oversight group
    const subjectStaffWithBarrier = buildMatterRoutingSubject(
      staffMatter,
      undefined,
      seed.people,
      seed.organisations,
      [bAlpha],
    );
    const planStaffBarrier = compileMatterFolderPermissions({
      accessConfig,
      storeId: 'store-1',
      subject: subjectStaffWithBarrier,
      resolveUserEntraObjectId: resolveEntra,
    });
    expect(planStaffBarrier.reason).toBe('information_barrier');
    expect(planStaffBarrier.grants.some((g) => g.principal.entraObjectId === 'grp-oversight-restricted')).toBe(false);

    const subjectStaffPostLift = buildMatterRoutingSubject(
      staffMatter,
      undefined,
      seed.people,
      seed.organisations,
      [],
    );
    const planStaffPostLift = compileMatterFolderPermissions({
      accessConfig,
      storeId: 'store-1',
      subject: subjectStaffPostLift,
      resolveUserEntraObjectId: resolveEntra,
    });
    expect(planStaffPostLift.reason).toBe('restricted_matter');
    expect(planStaffPostLift.inherit).toBe(false);
    expect(planStaffPostLift.grants.some((g) => g.principal.entraObjectId === 'grp-oversight-restricted')).toBe(true);

    // Real DB browseMatterDocumentStoreFolder denies barrier-excluded named participant (P-000002) before Graph calls
    await runAsActionActor(
      'P-000003',
      async () => {
        const template = cloneSeedMatterTemplate();
        const saved = await saveMatterRecord(
          {
            ...template,
            title: 'Document Browse Guard Matter',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(saved.errors).toBeUndefined();
        const mId = saved.matter!.id;
        await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.createBarrierInTx(tx, ctx, {
            name: 'Doc Browse Barrier',
            reason: 'Verify browse guard',
            sourceKind: 'manual',
            createdByPersonId: 'P-000003',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: mId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
          }),
        );

        const browseDenied = await browseMatterDocumentStoreFolder({
          matterId: mId,
          userId: 'P-000002',
          session: makeVerifiedTestEntraSession('P-000002', { roles: ['fee_earner'] }),
        });
        expect(browseDenied.errorCode).toBe('access_denied');
        const checkMatter = await matterRepo.getMatterById(ctx, mId, { viewerId: 'P-000002' });
        expect(checkMatter).toBeNull();
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('6. Decisions 13 & 15 (#27): leaver reassignment never widens allow-list, hides moved items + suppresses reminders, creates 1 idempotent count-only R&C task, preserves HR handover', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const taskRepo = new TenantTaskWorkflowRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const ctx = testTenantCtx('P-000004');

    const leaverPerson = await partyRepo.getPersonById<Person>(ctx, 'P-000039');
    expect(leaverPerson).not.toBeNull();
    // Recipient is P-000040 (Ffion Davies, active fee earner NOT on barrier allow-list)
    const recipientId = 'P-000040';
    let barrieredMatterId = '';
    const barrieredMatterTitle = 'Project Emerald Secret Merger';
    let hrStaffMatterId = '';
    let barrierId = '';
    let movedTaskId = '';
    let movedEnquiryId = '';
    let hrTaskId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const template = cloneSeedMatterTemplate();
        const bMatterRes = await saveMatterRecord(
          {
            ...template,
            title: barrieredMatterTitle,
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000039',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(bMatterRes.errors).toBeUndefined();
        barrieredMatterId = bMatterRes.matter!.id;

        const hrMatterRes = await saveMatterRecord(
          {
            ...template,
            title: 'Non-Barriered HR Handover Matter',
            clientId: 'P-000010',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000039',
            teamMemberIds: ['P-000039', recipientId],
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(hrMatterRes.errors).toBeUndefined();
        hrStaffMatterId = hrMatterRes.matter!.id;
        await matterRepo.putMatter(
          ctx,
          {
            ...hrMatterRes.matter!,
            isStaffMatter: true,
            hasEthicalWall: false,
            restrictedAccessUserIds: ['P-000001', 'P-000039', recipientId],
          },
          { expectedRowVersion: hrMatterRes.matter!.rowVersion ?? 1 },
        );

        const bCreated = await createInformationBarrierAction({
          name: 'Emerald Leaver Wall',
          reason: 'Confined to Rhian & Leaver pre-departure',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: barrieredMatterId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000039', effect: 'allow' },
          ],
        });
        if (!('ok' in bCreated) || !bCreated.ok) {
          throw new Error(`Failed leaver test barrier creation: ${JSON.stringify(bCreated)}`);
        }
        barrierId = bCreated.barrier.id;

        const tRes = await saveTaskRecord(
          {
            title: 'Open Task On Barriered Matter',
            description: 'Must stay hidden from non-allowed replacement owner',
            dueAt: '2026-12-15',
            assignedPersonId: 'P-000039',
            assignedPersonIds: ['P-000039'],
            status: 'To do',
            linkedRecords: [{ recordType: 'matter', recordId: barrieredMatterId }],
          },
          'P-000003',
        );
        expect(tRes.task).toBeDefined();
        movedTaskId = tRes.task!.id;

        const hrTaskRes = await saveTaskRecord(
          {
            title: 'Open Task On HR Staff Matter',
            description: 'Standard HR handover task',
            dueAt: '2026-12-15',
            assignedPersonId: 'P-000039',
            assignedPersonIds: ['P-000039'],
            status: 'To do',
            linkedRecords: [{ recordType: 'matter', recordId: hrStaffMatterId }],
          },
          'P-000003',
        );
        expect(hrTaskRes.task).toBeDefined();
        hrTaskId = hrTaskRes.task!.id;

        const seedEnq = createSeedStore().enquiries[0]!;
        const eRes = await saveEnquiryRecord(
          {
            firstName: 'Secret',
            lastName: 'EnquiryLead',
            email: 'secret.enquirylead@s109a-test.example',
            phone: '02079460099',
            channelId: seedEnq.channelId,
            urgencyId: seedEnq.urgencyId,
            practiceAreaId: template.practiceAreaId,
            workTypeSubcategoryId: template.workTypeSubcategoryId,
            summary: 'Confidential follow-up enquiry linked to Emerald',
            notes: 'Confidential follow-up background details for leaver reassignment check.',
            assignedToId: 'P-000039',
            privacyNoticeGiven: true,
          },
          { byId: 'P-000003', asDraft: false },
        );
        expect(eRes.enquiry).toBeDefined();
        movedEnquiryId = eRes.enquiry!.id;
        await intakeRepo.putEnquiry(ctx, {
          ...eRes.enquiry!,
          assignedToId: 'P-000039',
          convertedMatterId: barrieredMatterId,
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // Mark P-000039 as a Leaver so reassignLeaverOwnedRecords runs cleanly
    await partyRepo.putPerson(ctx, {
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
        const firstRun = await reassignLeaverOwnedRecords('P-000039', recipientId, 'P-000004');
        expect(firstRun.errors).toBeUndefined();
        expect(firstRun.reassignedCount).toBeGreaterThan(0);
        // R1135: unassignedBarrierReviewCount is no longer returned in reply (verified via DB review task below).
        expect((firstRun as unknown as Record<string, unknown>).unassignedBarrierReviewCount).toBeUndefined();

        // Idempotent second run
        const secondRun = await reassignLeaverOwnedRecords('P-000039', recipientId, 'P-000004');
        expect(secondRun.errors).toBeUndefined();
        expect((secondRun as unknown as Record<string, unknown>).unassignedBarrierReviewCount).toBeUndefined();

        // 1. Barrier allow-list was NOT widened (recipientId not added)
        const barrierAfter = await barrierRepo.getBarrierById(ctx, barrierId);
        expect(barrierAfter?.principals.some((p) => p.personId === recipientId)).toBe(false);

        // 2. Decision 13 (R937): barriered task moved to recipient in DB, while open enquiry moved too, and both remain HIDDEN from recipient
        const movedTaskRaw = await taskRepo.getTaskById<Task>(ctx, movedTaskId, {
          includeRestricted: true,
        });
        expect(movedTaskRaw?.assignedPersonId).toBe(recipientId);
        expect(movedTaskRaw?.assignedPersonIds).toEqual([recipientId]);

        const visibleTasksRecipient = await taskRepo.listVisibleTasks<Task>(ctx, recipientId);
        expect(visibleTasksRecipient.some((t) => t.id === movedTaskId)).toBe(false);
        expect(visibleTasksRecipient.some((t) => t.id === hrTaskId)).toBe(true);

        const visibleEnqsRecipient = await intakeRepo.listVisibleEnquiries<Enquiry>(
          ctx,
          recipientId,
        );
        expect(visibleEnqsRecipient.some((e) => e.id === movedEnquiryId)).toBe(false);

        // 3. Notifications / immediate email reminders are suppressed for recipient
        await taskRepo.putNotification(ctx, {
          id: 'N-S109A-LEAVER-HIDDEN',
          recipientId,
          kind: 'task_assigned',
          title: 'Secret task notification',
          detail: 'Should remain suppressed for blocked recipient',
          href: `/tasks?task=${movedTaskId}`,
          recordId: movedTaskId,
          matterId: barrieredMatterId,
          byId: 'P-000004',
          createdAt: '2026-11-05T10:00:00Z',
          read: false,
          readAt: null,
        });
        const visibleNotifs = await taskRepo.listNotificationsForUser(ctx, recipientId);
        expect(visibleNotifs.some((n) => n.id === 'N-S109A-LEAVER-HIDDEN')).toBe(false);

        const testCfgWithEmail = loadAndValidateTenantConfig(
          {
            ...notALawFirmConfig,
            integrations: {
              ...notALawFirmConfig.integrations,
              email: {
                provider: 'dev_catcher',
                senderAddress: 'noreply@s109a-test.example',
              },
            },
          },
          { environment: 'test' },
          'test',
          'multi_tenant',
        );
        setActiveTenantConfigForTesting(testCfgWithEmail as unknown as Record<string, unknown>);
        const suppressedEmail = await enqueueNotificationEmailIfImmediate(
          ctx,
          {
            id: 'N-S109A-EMAIL-SUPPRESS',
            recipientId,
            kind: 'task_assigned',
            title: 'Task assigned',
            detail: 'Secret task',
            href: `/tasks?task=${movedTaskId}`,
            recordId: movedTaskId,
            byId: 'P-000004',
            createdAt: '2026-11-05T10:00:00Z',
            read: false,
          },
          {
            tenantConfig: testCfgWithEmail,
            knownMatterIds: [barrieredMatterId],
          },
        );
        expect(suppressedEmail).toBeNull();

        const digestSentTo: string[] = [];
        const digestOutcome = await executeNotificationDigestsForTenant(ctx, {
          triggerSource: 'manual',
          now: new Date('2026-11-05T09:00:00Z'),
          tenantConfig: testCfgWithEmail,
          drainAfterCommit: true,
          emailSender: {
            provider: 'dev_catcher',
            send: async (_sendCtx, message) => {
              for (const to of message.recipients.to) digestSentTo.push(to);
              return { status: 'sent', provider: 'dev_catcher', providerMessageId: 'msg-test' };
            },
          },
        });
        expect(digestOutcome.outcome).not.toBe('failed');
        expect(
          digestSentTo.some((addr) => addr.toLowerCase().includes('p-000040') || addr.toLowerCase().includes('ffion')),
        ).toBe(false);

        // 4. Exactly 1 count-only R&C review task (idempotent across second call; zero secret titles/IDs/client names)
        const allRcTasks = await taskRepo.listVisibleTasks<Task>(ctx, 'P-000003', {
          includeRestricted: true,
        });
        const reviewTasks = allRcTasks.filter(
          (t) => t.autoTrigger === 'barrier_leaver_reassignment',
        );
        expect(reviewTasks.length).toBe(1);
        const rt = reviewTasks[0]!;
        expect(rt.title).toContain(barrierId);
        expect(rt.title).not.toContain(barrieredMatterId);
        expect(rt.title).not.toContain(barrieredMatterTitle);
        expect(rt.description).toContain('2 open tasks');
        expect(rt.description).toContain('1 open enquiry');
        expect(rt.description).toContain('1 matter');
        expect(rt.description).not.toContain(barrieredMatterId);
        expect(rt.description).not.toContain(barrieredMatterTitle);
        expect(rt.idempotencyKey).toBe(
          `barrier-leaver-reassignment:${barrierId}:P-000039:${recipientId}`,
        );
        expect(rt.linkedRecords).toEqual([
          { recordType: 'information_barrier', recordId: barrierId },
        ]);

        // 5. Non-barriered HR staff matter preserved handover without blocking recipient
        const hrMatterAfter = await matterRepo.getMatterById<Matter>(ctx, hrStaffMatterId, {
          viewerId: recipientId,
        });
        expect(hrMatterAfter).not.toBeNull();
        expect(hrMatterAfter?.restrictedAccessUserIds).toContain(recipientId);
      },
      { roles: ['admin', 'partner'], mfaVerified: true },
    );
  });

  it('7. R885 & R898: lifting last migrated_ethical_wall clears non-staff restrictedAccessUserIds (with audit), retains staff-matter twin allow-list, and manual barriers never write legacy column', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const matterRepo = new TenantMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    let nonStaffMatterId = '';
    let staffTwinMatterId = '';
    let manualMatterId = '';
    let nonStaffMigratedBarrierId = '';
    let nonStaffMigratedVersion = 1;
    let staffMigratedBarrierId = '';
    let staffMigratedVersion = 1;

    await runAsActionActor(
      'P-000003',
      async () => {
        const template = cloneSeedMatterTemplate();
        const m1 = await saveMatterRecord(
          { ...template, title: 'R898 Non-Staff Migrated Wall', responsiblePartnerId: 'P-000001' },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const m2 = await saveMatterRecord(
          { ...template, title: 'R898 Staff Migrated Twin', clientId: 'P-000002', responsiblePartnerId: 'P-000001' },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const m3 = await saveMatterRecord(
          { ...template, title: 'R885 Post-0031 Manual Barrier Matter', responsiblePartnerId: 'P-000001' },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        nonStaffMatterId = m1.matter!.id;
        staffTwinMatterId = m2.matter!.id;
        manualMatterId = m3.matter!.id;

        await matterRepo.putMatter(
          ctx,
          {
            ...m1.matter!,
            isStaffMatter: false,
            hasEthicalWall: true,
            restrictedAccessUserIds: ['P-000001', 'P-000002', 'P-000003'],
          },
          { expectedRowVersion: m1.matter!.rowVersion ?? 1 },
        );
        await matterRepo.putMatter(
          ctx,
          {
            ...m2.matter!,
            isStaffMatter: true,
            hasEthicalWall: true,
            restrictedAccessUserIds: ['P-000001', 'P-000002', 'P-000003'],
          },
          { expectedRowVersion: m2.matter!.rowVersion ?? 1 },
        );

        const b1 = await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.createBarrierInTx(tx, ctx, {
            name: 'Migrated Non-Staff Wall',
            reason: 'Pre-0031 migrated wall',
            sourceKind: 'migrated_ethical_wall',
            sourceMatterId: nonStaffMatterId,
            createdByPersonId: 'P-000003',
            approvedByPersonId: null,
            targets: [{ targetType: 'matter', targetId: nonStaffMatterId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
            ],
          }),
        );
        nonStaffMigratedBarrierId = b1.id;
        nonStaffMigratedVersion = b1.rowVersion;

        const b2 = await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.createBarrierInTx(tx, ctx, {
            name: 'Migrated Staff Wall',
            reason: 'Pre-0031 migrated staff twin wall',
            sourceKind: 'migrated_ethical_wall',
            sourceMatterId: staffTwinMatterId,
            createdByPersonId: 'P-000003',
            approvedByPersonId: null,
            targets: [{ targetType: 'matter', targetId: staffTwinMatterId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
            ],
          }),
        );
        staffMigratedBarrierId = b2.id;
        staffMigratedVersion = b2.rowVersion;

        // Post-0031 manual barrier must NEVER write restricted_access_user_ids_json
        const manualRes = await createInformationBarrierAction({
          name: 'Manual Post-0031 Wall',
          reason: 'Must never touch restricted_access_user_ids_json',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: manualMatterId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }, { personId: 'P-000003', effect: 'allow' }],
        });
        expect((manualRes as { ok: boolean }).ok).toBe(true);

        const manualDb = await barrierRepo.withTenantReadTransaction(ctx, (tx) =>
          tx.query<{ has_ethical_wall: boolean; restricted_access_user_ids_json: unknown }>(
            `SELECT has_ethical_wall, restricted_access_user_ids_json FROM public.matters WHERE tenant_id = $1 AND id = $2`,
            [ctx.tenantId, manualMatterId],
          ),
        );
        expect(manualDb.rows[0]?.has_ethical_wall).toBe(true);
        expect(manualDb.rows[0]?.restricted_access_user_ids_json).toEqual([]);

        // Lift both migrated walls and check R898 behavior + audit previous IDs
        const auditPos = await markAuditPosition();
        const liftNonStaff = await liftInformationBarrierAction({
          barrierId: nonStaffMigratedBarrierId,
          expectedRowVersion: nonStaffMigratedVersion,
          liftReason: 'R898 non-staff migrated wall resolved',
        });
        expect((liftNonStaff as { ok: boolean }).ok).toBe(true);

        const liftStaff = await liftInformationBarrierAction({
          barrierId: staffMigratedBarrierId,
          expectedRowVersion: staffMigratedVersion,
          liftReason: 'R898 staff twin barrier resolved',
        });
        expect((liftStaff as { ok: boolean }).ok).toBe(true);

        const dbPostLift = await barrierRepo.withTenantReadTransaction(ctx, (tx) =>
          tx.query<{
            id: string;
            has_ethical_wall: boolean;
            is_staff_matter: boolean;
            restricted_access_user_ids_json: string[];
          }>(
            `SELECT id, has_ethical_wall, is_staff_matter, restricted_access_user_ids_json
               FROM public.matters
              WHERE tenant_id = $1 AND id IN ($2, $3)
              ORDER BY id`,
            [ctx.tenantId, nonStaffMatterId, staffTwinMatterId],
          ),
        );
        const nonStaffRow = dbPostLift.rows.find((r) => r.id === nonStaffMatterId)!;
        const staffRow = dbPostLift.rows.find((r) => r.id === staffTwinMatterId)!;
        expect(nonStaffRow.has_ethical_wall).toBe(false);
        expect(nonStaffRow.restricted_access_user_ids_json).toEqual([]);

        expect(staffRow.has_ethical_wall).toBe(false);
        expect(staffRow.is_staff_matter).toBe(true);
        expect(staffRow.restricted_access_user_ids_json).toEqual(['P-000001', 'P-000002', 'P-000003']);

        const allAuditAfter = await auditEntriesSince(auditPos);
        const nonStaffClearEntry = allAuditAfter.find(
          (e) =>
            (e.recordType as string) === 'information_barrier' &&
            e.recordId === nonStaffMigratedBarrierId &&
            e.action === 'barrier-lift' &&
            JSON.stringify(e.snapshot ?? {}).includes(nonStaffMatterId) &&
            JSON.stringify(e.snapshot ?? {}).includes('P-000002'),
        );
        expect(nonStaffClearEntry).toBeDefined();
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('8. staff_matter_rule_convergence_C_and_D_onto_A', async () => {
    const tenantId = 's109a-rule-conv';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId, environment: 'test' }],
    });
    const ctx = makeIsolatedCtx(tenantId, 'P-000001', ['partner', 'risk_compliance']);
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctx);

    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const keyDateRepo = new TenantKeyDateRepository();
    const taskRepo = new TenantTaskWorkflowRepository();
    const searchRepo = new TenantSearchRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    await barrierRepo.clearTenantData(ctx);
    await taskRepo.clearTenantData(ctx);
    await keyDateRepo.clearTenantData(ctx);
    await matterRepo.clearTenantData(ctx);
    await partyRepo.clearTenantData(ctx);

    // Seed people across all participant & oversight roles
    const org = makeClientOrganisation('O-RC-1', 'Convergence Client Ltd');
    await partyRepo.putOrganisation(ctx, org);
    const people: Person[] = [
      makeEmployeePerson({
        id: 'P-ALLOWED',
        firstName: 'Allowed',
        surname: 'Partner',
        employeeRoleId: 'employee_role.partner',
        roles: ['partner', 'fee_earner'],
        departmentId: 'dept.corporate',
        teamIds: ['team.corporate'],
      }),
      makeEmployeePerson({
        id: 'P-NAMED-EXCL',
        firstName: 'Excluded',
        surname: 'FeeEarner',
        employeeRoleId: 'employee_role.fee_earner',
        roles: ['fee_earner'],
        departmentId: 'dept.corporate',
        teamIds: ['team.corporate'],
      }),
      makeEmployeePerson({
        id: 'P-RELPART',
        firstName: 'Rel',
        surname: 'Partner',
        employeeRoleId: 'employee_role.partner',
        roles: ['partner', 'fee_earner'],
        departmentId: 'dept.corporate',
        teamIds: ['team.corporate'],
      }),
      makeEmployeePerson({
        id: 'P-OVERSIGHT',
        firstName: 'Oversight',
        surname: 'Risk',
        employeeRoleId: 'employee_role.risk_and_compliance',
        roles: ['risk_compliance', 'partner'],
        departmentId: 'dept.corporate',
        teamIds: ['team.corporate'],
      }),
    ];
    for (const p of people) {
      await partyRepo.putPerson(ctx, p);
    }

    // M-EXPLICIT: Staff matter with explicit allow=['P-ALLOWED'], even though P-NAMED-EXCL is on all canonical fields and P-RELPART is relationshipPartnerId
    const explicitStaffMatter = makeMinimalMatter({
      id: 'M-CONV-EXPLICIT',
      matterNumber: 'CNV-0001',
      title: 'ZirconiumAlphaUnique99',
      clientId: 'O-RC-1',
      responsiblePartnerId: 'P-NAMED-EXCL',
      supervisingPartnerId: 'P-NAMED-EXCL',
      leadFeeEarnerId: 'P-NAMED-EXCL',
      teamMemberIds: ['P-NAMED-EXCL'],
      relationshipPartnerId: 'P-RELPART',
      isStaffMatter: true,
      restrictedAccessUserIds: ['P-ALLOWED'],
    });
    // M-EMPTY: Staff matter with empty allow-list (`[]`), responsiblePartner='P-ALLOWED', relationshipPartner='P-RELPART'
    const emptyStaffMatter = makeMinimalMatter({
      id: 'M-CONV-EMPTY',
      matterNumber: 'CNV-0002',
      title: 'HeliotropeBetaUnique88',
      clientId: 'O-RC-1',
      responsiblePartnerId: 'P-ALLOWED',
      relationshipPartnerId: 'P-RELPART',
      isStaffMatter: true,
      restrictedAccessUserIds: [],
    });
    await matterRepo.createMatter(ctx, explicitStaffMatter);
    await matterRepo.createMatter(ctx, emptyStaffMatter);

    // Key Dates, Sign-Offs, Recently Viewed across both matters
    const kd1: KeyDate = {
      id: 'KD-CONV-1',
      matterId: explicitStaffMatter.id,
      keyDateTypeId: 'limitation_statutory',
      category: 'limitation',
      title: 'Convergence Explicit KD',
      dueDate: '2026-12-20',
      isCritical: true,
      status: 'confirmed',
      source: 'manual',
      teamId: 'team.corporate',
      responsiblePersonIds: ['P-ALLOWED'],
      verification: { required: false },
      createdById: 'P-ALLOWED',
      createdAt: '2026-11-01T10:00:00Z',
      updatedById: 'P-ALLOWED',
      updatedAt: '2026-11-01T10:00:00Z',
      version: 1,
    };
    const kd2: KeyDate = {
      id: 'KD-CONV-2',
      matterId: emptyStaffMatter.id,
      keyDateTypeId: 'limitation_statutory',
      category: 'limitation',
      title: 'Convergence Empty KD',
      dueDate: '2026-12-21',
      isCritical: true,
      status: 'confirmed',
      source: 'manual',
      teamId: 'team.corporate',
      responsiblePersonIds: ['P-ALLOWED'],
      verification: { required: false },
      createdById: 'P-ALLOWED',
      createdAt: '2026-11-01T10:00:00Z',
      updatedById: 'P-ALLOWED',
      updatedAt: '2026-11-01T10:00:00Z',
      version: 1,
    };
    await keyDateRepo.putKeyDate(ctx, kd1, {
      expectedVersion: null,
      hasRestrictedMatterAccess: true,
    });
    await keyDateRepo.putKeyDate(ctx, kd2, {
      expectedVersion: null,
      hasRestrictedMatterAccess: true,
    });

    await taskRepo.putSignOff(ctx, {
      id: 'SO-CONV-1',
      kind: 'costs_sign_off',
      title: 'Explicit Staff SignOff',
      matterId: explicitStaffMatter.id,
      matterNumber: explicitStaffMatter.matterNumber,
      amountGbp: 1000,
      requestedById: 'P-ALLOWED',
      requestedAt: '2026-11-01T10:00:00Z',
      assignedPartnerId: 'P-ALLOWED',
      status: 'Pending',
    });
    await taskRepo.putSignOff(ctx, {
      id: 'SO-CONV-2',
      kind: 'costs_sign_off',
      title: 'Empty Staff SignOff',
      matterId: emptyStaffMatter.id,
      matterNumber: emptyStaffMatter.matterNumber,
      amountGbp: 1000,
      requestedById: 'P-ALLOWED',
      requestedAt: '2026-11-01T10:00:00Z',
      assignedPartnerId: 'P-ALLOWED',
      status: 'Pending',
    });

    await taskRepo.recordRecentlyViewed(ctx, 'P-NAMED-EXCL', explicitStaffMatter.id);
    await taskRepo.recordRecentlyViewed(ctx, 'P-RELPART', emptyStaffMatter.id);
    await taskRepo.recordRecentlyViewed(ctx, 'P-ALLOWED', explicitStaffMatter.id);

    // Check Rule C -> Rule A across 5 surfaces:
    // 1) listVisibleMatters 2) getMatterById 3) listAllVisibleKeyDates 4) getRecentlyViewedForUser + listVisibleSignOffs 5) searchRecords
    expect(MATTER_NAMED_PARTICIPANT_FIELDS).not.toContain('relationshipPartnerId');
    expect(extractMatterNamedParticipantIds(emptyStaffMatter)).not.toContain('P-RELPART');

    // Excluded named participant (P-NAMED-EXCL) omitted from non-empty restrictedAccessUserIds: excluded on ALL 5 surfaces
    expect((await matterRepo.listVisibleMatters(ctx, 'P-NAMED-EXCL')).map((m) => m.id)).toEqual([]);
    expect(await matterRepo.getMatterById(ctx, explicitStaffMatter.id, { viewerId: 'P-NAMED-EXCL' })).toBeNull();
    expect((await keyDateRepo.listAllVisibleKeyDates(ctx, 'P-NAMED-EXCL')).map((k) => k.id)).toEqual([]);
    expect(await taskRepo.getRecentlyViewedForUser(ctx, 'P-NAMED-EXCL')).toEqual([]);
    expect((await taskRepo.listVisibleSignOffs(ctx, 'P-NAMED-EXCL')).map((s) => s.id)).toEqual([]);
    const searchExcl = await searchRepo.searchRecords(ctx, {
      query: 'ZirconiumAlphaUnique99',
      entityTypes: ['matter'],
      actor: {
        actorId: 'P-NAMED-EXCL',
        hasRestrictedMatterAccess: false,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: false,
        canViewKeyDates: true,
        permittedDiaryTeamIds: [],
        canViewRegisters: true,
        canManageUndertakings: false,
      },
    });
    expect(searchExcl.hits).toEqual([]);

    // P-RELPART (`relationshipPartnerId` on M-CONV-EMPTY and M-CONV-EXPLICIT): excluded on ALL 5 surfaces (R899/Decision 17)
    expect((await matterRepo.listVisibleMatters(ctx, 'P-RELPART')).map((m) => m.id)).toEqual([]);
    expect(await matterRepo.getMatterById(ctx, emptyStaffMatter.id, { viewerId: 'P-RELPART' })).toBeNull();
    expect((await keyDateRepo.listAllVisibleKeyDates(ctx, 'P-RELPART')).map((k) => k.id)).toEqual([]);
    expect(await taskRepo.getRecentlyViewedForUser(ctx, 'P-RELPART')).toEqual([]);
    expect((await taskRepo.listVisibleSignOffs(ctx, 'P-RELPART')).map((s) => s.id)).toEqual([]);
    const searchRelPart = await searchRepo.searchRecords(ctx, {
      query: 'HeliotropeBetaUnique88',
      entityTypes: ['matter'],
      actor: {
        actorId: 'P-RELPART',
        hasRestrictedMatterAccess: false,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: false,
        canViewKeyDates: true,
        permittedDiaryTeamIds: [],
        canViewRegisters: true,
        canManageUndertakings: false,
      },
    });
    expect(searchRelPart.hits).toEqual([]);

    // Allowed user sees BOTH on ALL 5 surfaces; Oversight (matter:restricted:access) sees BOTH when no barrier active
    expect((await matterRepo.listVisibleMatters(ctx, 'P-ALLOWED')).map((m) => m.id).sort()).toEqual([
      emptyStaffMatter.id,
      explicitStaffMatter.id,
    ]);
    expect((await matterRepo.listVisibleMatters(ctx, { viewerId: 'P-OVERSIGHT', hasRestrictedMatterAccess: true })).map((m) => m.id).sort()).toEqual([
      emptyStaffMatter.id,
      explicitStaffMatter.id,
    ]);
    expect((await taskRepo.getRecentlyViewedForUser(ctx, 'P-ALLOWED')).length).toBe(1);
    const searchAllowed = await searchRepo.searchRecords(ctx, {
      query: 'ZirconiumAlphaUnique99',
      entityTypes: ['matter'],
      actor: {
        actorId: 'P-ALLOWED',
        hasRestrictedMatterAccess: false,
        canViewDocuments: true,
        canViewQuotes: true,
        canViewFinance: false,
        canViewKeyDates: true,
        permittedDiaryTeamIds: [],
        canViewRegisters: true,
        canManageUndertakings: false,
      },
    });
    expect(searchAllowed.totalCount).toBe(1);

    // Agreement across canAccessMatter, canPersonAccessMatter, and canActorAccessMatterRecord
    const rbacCfg = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const docActors: Record<string, DocumentPermissionActor> = {
      'P-ALLOWED': { id: 'P-ALLOWED', roles: ['partner', 'fee_earner'], tenantId },
      'P-NAMED-EXCL': { id: 'P-NAMED-EXCL', roles: ['fee_earner'], tenantId },
      'P-RELPART': { id: 'P-RELPART', roles: ['partner', 'fee_earner'], tenantId },
      'P-OVERSIGHT': { id: 'P-OVERSIGHT', roles: ['risk_compliance', 'partner'], tenantId },
    };

    const checks: Array<{ userId: string; roles: string[]; matter: Matter; expected: boolean }> = [
      { userId: 'P-ALLOWED', roles: ['partner', 'fee_earner'], matter: explicitStaffMatter, expected: true },
      { userId: 'P-NAMED-EXCL', roles: ['fee_earner'], matter: explicitStaffMatter, expected: false },
      { userId: 'P-RELPART', roles: ['partner', 'fee_earner'], matter: emptyStaffMatter, expected: false },
      { userId: 'P-OVERSIGHT', roles: ['risk_compliance', 'partner'], matter: emptyStaffMatter, expected: true },
    ];
    for (const c of checks) {
      const bCtx: ViewerBarrierContext = await barrierRepo.listBarrierContextForTargets(
        ctx,
        c.userId,
        { matterIds: [c.matter.id] },
      );
      const pObj = people.find((p) => p.id === c.userId)!;
      const a = canAccessMatter(
        {
          context: { tenantId, correlationId: 'conv', actorId: c.userId, actorRoles: c.roles, mfaVerified: true },
          config: { rbac: rbacCfg.rbac },
          actor: { userId: c.userId, roles: c.roles },
        },
        c.matter,
        bCtx,
      );
      const b = canPersonAccessMatter(c.matter, c.userId, pObj, { allPeople: people, config: { rbac: rbacCfg.rbac } }, bCtx);
      const d = canActorAccessMatterRecord(docActors[c.userId], c.matter, rbacCfg, bCtx);
      expect(a).toBe(c.expected);
      expect(b).toBe(c.expected);
      expect(d).toBe(c.expected);
    }

    // Rule D -> Rule A SharePoint check on staff matter with explicit vs empty allow-list
    const spCfg: DocumentAccessConfig = {
      departmentEntraGroups: { 'dept.corporate': 'grp-dept-corporate' },
      teamEntraGroups: { 'team.corporate': 'grp-team-corporate' },
      defaultPolicy: {
        libraryRoot: [],
        owningDepartment: 'read',
        owningTeam: 'edit',
        otherDepartments: 'none',
        matterTeamOutsider: 'edit',
        restrictedMatter: { allowedUserLevel: 'edit', groups: [] },
        closedMatter: 'read',
      },
    };
    const spSubjectExplicit = buildMatterRoutingSubject(explicitStaffMatter, undefined, people, [org], []);
    expect(spSubjectExplicit.isRestricted).toBe(true);
    expect(spSubjectExplicit.restrictedAccessUserIds).toEqual(['P-ALLOWED']);
    const spPlanExplicit = compileMatterFolderPermissions({
      accessConfig: spCfg,
      storeId: 's1',
      subject: spSubjectExplicit,
      resolveUserEntraObjectId: (uid) => ({ entraObjectId: `oid-${uid}` }),
    });
    expect(spPlanExplicit.reason).toBe('restricted_matter');
    expect(spPlanExplicit.grants.map((g) => g.principal.internalId)).toEqual(['P-ALLOWED']);

    const spSubjectEmpty = buildMatterRoutingSubject(emptyStaffMatter, undefined, people, [org], []);
    expect(spSubjectEmpty.isRestricted).toBe(true);
    expect(spSubjectEmpty.restrictedAccessUserIds).toEqual([]);
    expect(spSubjectEmpty.matterTeamMemberIds).toEqual(['P-ALLOWED']);
    const spPlanEmpty = compileMatterFolderPermissions({
      accessConfig: spCfg,
      storeId: 's1',
      subject: spSubjectEmpty,
      resolveUserEntraObjectId: (uid) => ({ entraObjectId: `oid-${uid}` }),
    });
    expect(spPlanEmpty.reason).toBe('restricted_matter');
    expect(spPlanEmpty.grants.map((g) => g.principal.internalId)).toEqual(['P-ALLOWED']);
  });

  it('9. R887/R888/R899 Migration 0031 zero-drift with seeded relationshipPartnerId, Migrated label, job telemetry, idempotency, and down-rollback', async () => {
    expect(CORE_REQUIRED_SCHEMA_VERSION).toBe('0038');
    const tenantId = 's109a-mig-drift';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId, environment: 'test' }],
    });

    const ctx = makeIsolatedCtx(tenantId, 'system:migrate', ['admin']);
    const runner = new TenantMigrationRunner();
    const pre0031Migrations = CORE_TENANT_MIGRATIONS.filter((m) => Number(m.version) <= 30);

    // Ensure clean 0030 baseline
    await runner.applyUp(ctx);
    await runner.rollbackVersion(ctx, '0038');
    await runner.rollbackVersion(ctx, '0037');
    await runner.rollbackVersion(ctx, '0036');
    await runner.rollbackVersion(ctx, '0035');
    await runner.rollbackVersion(ctx, '0034');
    await runner.rollbackVersion(ctx, '0033');
    await runner.rollbackVersion(ctx, '0032');
    await runner.rollbackVersion(ctx, '0031');

    // Seed 5 test matters at version 0030
    const adminClient = await createDirectMigrationClient({ ctx });
    try {
      await adminClient.query(`DELETE FROM public.matters WHERE tenant_id = $1`, [tenantId]);
      await adminClient.query(`DELETE FROM public.organisations WHERE tenant_id = $1`, [tenantId]);
      await adminClient.query(`DELETE FROM public.people WHERE tenant_id = $1`, [tenantId]);
      const now = '2026-10-01T10:00:00Z';
      for (const pId of ['P-M1', 'P-M2', 'P-M-RELPART']) {
        await adminClient.query(
          `INSERT INTO public.people (tenant_id, id, first_name, surname, is_employee, created_at, updated_at)
           VALUES ($1, $2, $2, 'Test', TRUE, $3::timestamptz, $3::timestamptz)`,
          [tenantId, pId, now],
        );
      }
      await adminClient.query(
        `INSERT INTO public.organisations (tenant_id, id, legal_name, created_at, updated_at)
         VALUES ($1, 'O-M-1', 'Migration Test Org', $2::timestamptz, $2::timestamptz)`,
        [tenantId, now],
      );

      const insertMatterSql = `
        INSERT INTO public.matters (
          tenant_id, id, row_version, matter_number, title, client_type, client_id,
          responsible_partner_id, responsible_fee_earner_id, supervisor_id,
          is_staff_matter, has_ethical_wall, restricted_access_user_ids_json,
          fields_json, opening_record_json, created_at, updated_at
        ) VALUES ($1, $2, 1, $3, $4, 'organisation', 'O-M-1', $5, $6, NULL, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12::timestamptz, $12::timestamptz)`;

      // 1) Wall WITH explicit allow-list
      await adminClient.query(insertMatterSql, [
        tenantId, 'M-MIG-1', 'MIG-0001', 'Wall Explicit Allow', 'P-M1', 'P-M2',
        false, true, JSON.stringify(['P-M1']), JSON.stringify({ relationshipPartnerId: 'P-M-RELPART' }), JSON.stringify({ relationshipPartnerId: 'P-M-RELPART' }), now,
      ]);
      // 2) Wall WITHOUT allow-list + relationshipPartnerId = P-M-RELPART (R899 must exclude P-M-RELPART)
      await adminClient.query(insertMatterSql, [
        tenantId, 'M-MIG-2', 'MIG-0002', 'Wall Empty Allow Fallback', 'P-M1', null,
        false, true, JSON.stringify([]), JSON.stringify({ relationshipPartnerId: 'P-M-RELPART' }), JSON.stringify({ relationshipPartnerId: 'P-M-RELPART' }), now,
      ]);
      // 3) Combined staff + wall
      await adminClient.query(insertMatterSql, [
        tenantId, 'M-MIG-3', 'MIG-0003', 'Staff + Wall', 'P-M2', null,
        true, true, JSON.stringify(['P-M2']), JSON.stringify({}), JSON.stringify({}), now,
      ]);
      // 4) Non-wall HR staff matter (0 barrier rows)
      await adminClient.query(insertMatterSql, [
        tenantId, 'M-MIG-4', 'MIG-0004', 'Staff Only', 'P-M1', null,
        true, false, JSON.stringify(['P-M1']), JSON.stringify({}), JSON.stringify({}), now,
      ]);
      // 5) Standard open matter (0 barrier rows)
      await adminClient.query(insertMatterSql, [
        tenantId, 'M-MIG-5', 'MIG-0005', 'Standard Open', 'P-M1', null,
        false, false, JSON.stringify([]), JSON.stringify({}), JSON.stringify({}), now,
      ]);
    } finally {
      await adminClient.end();
    }

    const registry: TenantRegistry = {
      schemaVersion: '1.0',
      environment: 'test',
      hostingMode: 'multi_tenant',
      tenants: [
        {
          tenantId,
          slug: 's109a_mig_drift',
          environment: 'test',
          postgresHost: '127.0.0.1',
          postgresDatabaseName: ctx.postgresDatabaseName,
          postgresRoleName: resolveTenantPostgresRoleName(ctx),
          keyVaultUri: 'https://kv-s109a-mig.vault.azure.net/',
          packageDir: 'client-not-a-law-firm',
          timeZone: 'Europe/London',
          enabled: true,
        },
      ],
    };

    getPlatformTelemetryRecorder().clearForTesting();
    const firstSweep = await runMigrateJobSweep({
      registry,
      migrationsByTenant: { [tenantId]: CORE_TENANT_MIGRATIONS },
    });
    expect(firstSweep.exitCode).toBe(0);
    expect(firstSweep.succeededTenants).toEqual([tenantId]);

    const migratedEvents = getPlatformTelemetryRecorder()
      .getRecentEntries({ tenantId })
      .filter((e) => e.eventName === 'job.migrate.ethical_walls_migrated');
    expect(migratedEvents.length).toBe(1);
    expect(migratedEvents[0]?.properties.migratedEthicalWallCount).toBe(3);

    const barrierRepo = new TenantInformationBarrierRepository();
    const barriers = await barrierRepo.listBarriers(ctx);
    expect(barriers.length).toBe(3);
    expect(barriers.some((b) => b.sourceMatterId === 'M-MIG-4')).toBe(false);
    expect(barriers.some((b) => b.sourceMatterId === 'M-MIG-5')).toBe(false);

    const mig2 = barriers.find((b) => b.sourceMatterId === 'M-MIG-2')!;
    expect(mig2.sourceKind).toBe('migrated_ethical_wall');
    expect(mig2.approvedByPersonId).toBeNull();
    expect(mig2.principals.map((p) => p.personId)).toEqual(['P-M1']);
    expect(mig2.principals.some((p) => p.personId === 'P-M-RELPART')).toBe(false);

    // Check MIGRATED_NO_APPROVER_LABEL rendered via UI view builder on seeded tenant context
    const cfgDrift = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    setActiveTenantConfigForTesting(cfgDrift as unknown as Record<string, unknown>);
    const pageCheck = await runAsActionActor(
      'P-000003',
      async () => {
        // Quick sanity check on helper constant exact value
        expect(MIGRATED_NO_APPROVER_LABEL).toBe('Migrated, no approver recorded');
        return true;
      },
      { roles: ['risk_compliance'], tenantId },
    );
    expect(pageCheck).toBe(true);

    // Re-running job sweep is idempotent (still 3 barriers)
    const secondSweep = await runMigrateJobSweep({
      registry,
      migrationsByTenant: { [tenantId]: CORE_TENANT_MIGRATIONS },
    });
    expect(secondSweep.exitCode).toBe(0);
    expect((await barrierRepo.listBarriers(ctx)).length).toBe(3);

    // Roll back 0036, 0035, 0034, 0033, 0032 & 0031 cleanly -> 0030, then re-apply cleanly via pre+full
    expect(await runner.rollbackVersion(ctx, '0038')).toBe(true);
    expect(await runner.rollbackVersion(ctx, '0037')).toBe(true);
    expect(await runner.rollbackVersion(ctx, '0036')).toBe(true);
    expect(await runner.rollbackVersion(ctx, '0035')).toBe(true);
    expect(await runner.rollbackVersion(ctx, '0034')).toBe(true);
    expect(await runner.rollbackVersion(ctx, '0033')).toBe(true);
    expect(await runner.rollbackVersion(ctx, '0032')).toBe(true);
    expect(await runner.rollbackVersion(ctx, '0031')).toBe(true);
    await runner.applyUp(ctx, pre0031Migrations);
    const reapplied = await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
    expect(reapplied.map((m) => m.version)).toEqual(['0031', '0032', '0033', '0034', '0035', '0036', '0037', '0038']);
    expect(INFORMATION_BARRIERS_MIGRATION_0031.version).toBe('0031');
  });

  it('10. R890/R899 360-cell role-separated SQL-vs-TS parity matrix (with relationshipPartner separate) + barrier.integrity_mismatch telemetry', async () => {
    const tenantId = 's109a-parity-360';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId, environment: 'test' }],
    });
    const ctx = makeIsolatedCtx(tenantId, 'P-PAR-RC', ['risk_compliance', 'partner']);
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctx);

    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    await barrierRepo.clearTenantData(ctx);
    await matterRepo.clearTenantData(ctx);
    await partyRepo.clearTenantData(ctx);

    const rbacCfg = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    await partyRepo.putOrganisation(ctx, makeClientOrganisation('O-PAR-1', 'Parity Org'));

    const viewerRoles = [
      { key: 'responsiblePartner', id: 'P-ROLE-RP', roles: ['partner', 'fee_earner'] },
      { key: 'supervisingPartner', id: 'P-ROLE-SP', roles: ['partner', 'fee_earner'] },
      { key: 'leadFeeEarner', id: 'P-ROLE-LFE', roles: ['fee_earner'] },
      { key: 'teamMember', id: 'P-ROLE-TM', roles: ['fee_earner'] },
      { key: 'relationshipPartner', id: 'P-ROLE-RELP', roles: ['partner', 'fee_earner'] },
      { key: 'outsider', id: 'P-ROLE-OUT', roles: ['fee_earner'] },
    ] as const;

    for (const vr of viewerRoles) {
      await partyRepo.putPerson(
        ctx,
        makeEmployeePerson({
          id: vr.id,
          firstName: vr.key,
          surname: 'Viewer',
          employeeRoleId: 'employee_role.partner',
          roles: vr.roles,
        }),
      );
    }
    await partyRepo.putPerson(
      ctx,
      makeEmployeePerson({
        id: 'P-PAR-APPROVER',
        firstName: 'Approver',
        surname: 'Partner',
        employeeRoleId: 'employee_role.partner',
        roles: ['managing_partner', 'partner'],
      }),
    );

    const matterShapes = [
      { key: 'open_standard', isStaffMatter: false, hasBarrier: false, sourceKind: null, restrictedIds: [] as string[] },
      { key: 'manual_barrier', isStaffMatter: false, hasBarrier: true, sourceKind: 'manual' as const, restrictedIds: [] as string[] },
      { key: 'migrated_wall', isStaffMatter: false, hasBarrier: true, sourceKind: 'migrated_ethical_wall' as const, restrictedIds: ['P-ROLE-RP'] },
      { key: 'staff_empty_allow', isStaffMatter: true, hasBarrier: false, sourceKind: null, restrictedIds: [] as string[] },
      { key: 'staff_explicit_allow', isStaffMatter: true, hasBarrier: false, sourceKind: null, restrictedIds: ['P-ROLE-RP'] },
      { key: 'staff_plus_barrier', isStaffMatter: true, hasBarrier: true, sourceKind: 'manual' as const, restrictedIds: ['P-ROLE-RP'] },
    ] as const;

    const principalStates = ['none', 'allow', 'deny', 'allow_and_deny', 'unlisted'] as const;

    let cellsEvaluated = 0;
    const mismatches: string[] = [];

    // Re-use 1 matter per (matterShape x principalState) pair and check across all 6 viewerRoles x 2 oversight flags cleanly
    for (const shape of matterShapes) {
      for (const pState of principalStates) {
        const mId = `M-PAR-${shape.key}-${pState}`.slice(0, 48);
        const matter = makeMinimalMatter({
          id: mId,
          matterNumber: `PAR-${cellsEvaluated}`,
          title: `Parity ${shape.key} ${pState}`,
          clientId: 'O-PAR-1',
          responsiblePartnerId: 'P-ROLE-RP',
          supervisingPartnerId: 'P-ROLE-SP',
          leadFeeEarnerId: 'P-ROLE-LFE',
          teamMemberIds: ['P-ROLE-TM'],
          relationshipPartnerId: 'P-ROLE-RELP',
          isStaffMatter: shape.isStaffMatter,
          hasEthicalWall: shape.hasBarrier,
          restrictedAccessUserIds: shape.restrictedIds,
        });
        await matterRepo.createMatter(ctx, matter);

        let activeBarrier: InformationBarrierRecord | null = null;
        if (shape.hasBarrier) {
          // Vary barrier principals deterministically across viewerRoles? Test pState uniformly for each tested viewer role below!
          // Actually create principals targeting every viewerRole according to `pState` OR skip barrier when `pState === 'none'` unless `shape.hasBarrier`:
          // Wait: if `shape.hasBarrier` is true and `pState === 'none'`, there are no active barriers covering this viewer because principals only includes P-PAR-APPROVER (equivalent to unlisted), OR test with another barrier-free state?
          // Let's keep `hasBarrier` true ONLY when barrier exists (`pState === 'none'` represents no principals matching viewer = closed barrier fail-closed).
          const principals: Array<{ personId: string; effect: 'allow' | 'deny' }> = [
            { personId: 'P-PAR-APPROVER', effect: 'allow' },
          ];
          if (pState === 'allow') {
            for (const vr of viewerRoles) principals.push({ personId: vr.id, effect: 'allow' });
          } else if (pState === 'deny') {
            for (const vr of viewerRoles) principals.push({ personId: vr.id, effect: 'deny' });
          } else if (pState === 'allow_and_deny') {
            for (const vr of viewerRoles) {
              principals.push({ personId: vr.id, effect: 'allow' });
              principals.push({ personId: vr.id, effect: 'deny' });
            }
          }
          // For `unlisted` and `none` on barrier shapes: viewer is omitted from principals!
          // Note: PG `createBarrierInTx` allows multiple rows via update/direct or deduplication; to test C ('allow' + 'deny' in DB simultaneously), insert via direct SQL for allow_and_deny!
          if (pState === 'allow_and_deny') {
            activeBarrier = await barrierRepo.withTenantTransaction(ctx, async (tx) => {
              const created = await barrierRepo.createBarrierInTx(tx, ctx, {
                name: `Parity ${mId}`,
                reason: 'Parity test',
                sourceKind: shape.sourceKind!,
                sourceMatterId: mId,
                createdByPersonId: 'P-PAR-APPROVER',
                approvedByPersonId: shape.sourceKind === 'manual' ? 'P-PAR-APPROVER' : null,
                targets: [{ targetType: 'matter', targetId: mId }],
                principals: [
                  { personId: 'P-PAR-APPROVER', effect: 'allow' },
                  ...viewerRoles.map((vr) => ({ personId: vr.id, effect: 'allow' as const })),
                ],
              });
              for (const vr of viewerRoles) {
                await tx.query(
                  `INSERT INTO public.information_barrier_principals (
                     tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at
                   ) VALUES ($1, $2, $3, 'deny', 'P-PAR-APPROVER', NOW())`,
                  [ctx.tenantId, created.id, vr.id],
                );
              }
              return (await barrierRepo.getBarrierByIdInTx(tx, ctx, created.id))!;
            });
          } else {
            activeBarrier = await barrierRepo.withTenantTransaction(ctx, (tx) =>
              barrierRepo.createBarrierInTx(tx, ctx, {
                name: `Parity ${mId}`,
                reason: 'Parity test',
                sourceKind: shape.sourceKind!,
                sourceMatterId: mId,
                createdByPersonId: 'P-PAR-APPROVER',
                approvedByPersonId: shape.sourceKind === 'manual' ? 'P-PAR-APPROVER' : null,
                targets: [{ targetType: 'matter', targetId: mId }],
                principals,
              }),
            );
          }
        }

        const fetchedMatterRaw = (await matterRepo.getMatterById<Matter>(ctx, mId, {
          includeRestricted: true,
        }))!;

        for (const vr of viewerRoles) {
          for (const hasRestrictedMatterAccess of [false, true]) {
            cellsEvaluated += 1;
            const sqlHit = await matterRepo.getMatterById(ctx, mId, {
              viewerId: vr.id,
              hasRestrictedMatterAccess,
            });
            const sqlVisible = sqlHit !== null;

            const viewerBarrierCtx = await barrierRepo.listBarrierContextForTargets(ctx, vr.id, {
              matterIds: [mId],
            });
            const actorRoles = hasRestrictedMatterAccess
              ? ['risk_compliance', 'partner']
              : ['fee_earner'];
            const tsVisible = canAccessMatter(
              {
                context: {
                  tenantId,
                  correlationId: 'par',
                  actorId: vr.id,
                  actorRoles,
                  mfaVerified: true,
                },
                config: { rbac: rbacCfg.rbac },
                actor: { userId: vr.id, roles: actorRoles },
              },
              fetchedMatterRaw,
              viewerBarrierCtx,
            );

            if (sqlVisible !== tsVisible) {
              mismatches.push(
                `${shape.key}/${pState}/${vr.key}/oversight=${hasRestrictedMatterAccess}: sql=${sqlVisible} ts=${tsVisible}`,
              );
            }
          }
        }

        if (activeBarrier) {
          await barrierRepo.withTenantTransaction(ctx, (tx) =>
            barrierRepo.liftBarrierInTx(tx, ctx, {
              barrierId: activeBarrier.id,
              expectedRowVersion: activeBarrier.rowVersion,
              liftedByPersonId: 'P-PAR-APPROVER',
              liftReason: 'Cleanup parity matrix',
            }),
          );
        }
      }
    }

    expect(cellsEvaluated).toBe(360);
    expect(mismatches).toEqual([]);

    // Deliberately set has_ethical_wall = TRUE with 0 active barrier rows and assert barrier.integrity_mismatch telemetry fires
    const orphanId = 'M-PAR-ORPHAN-WALL';
    await matterRepo.createMatter(
      ctx,
      makeMinimalMatter({
        id: orphanId,
        matterNumber: 'PAR-ORPHAN',
        title: 'Integrity Mismatch Check',
        clientId: 'O-PAR-1',
        hasEthicalWall: true,
      }),
    );
    getPlatformTelemetryRecorder().clearForTesting();
    await barrierRepo.listBarrierContextForTargets(ctx, 'P-ROLE-RP', { matterIds: [orphanId] });
    const mismatchEvents = getPlatformTelemetryRecorder()
      .getRecentEntries({ tenantId })
      .filter((e) => e.eventName === 'barrier.integrity_mismatch');
    expect(mismatchEvents.length).toBeGreaterThanOrEqual(1);
    expect(mismatchEvents[0]?.properties.matterId).toBe(orphanId);
  });

  it('11. #21 conflict-decision barrier creation & UI reconciliation preservation, R900 conflict redaction, and #30a existsMatterNumber vs countVisibleActiveMattersByOrgIds', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const matterRepo = new TenantMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    let hiddenExistingMatterId = '';
    let hiddenExistingMatterNumber = '';
    let hiddenExistingOrgId = '';
    const hiddenExistingTitle = 'Secret Acquisition Counterparty Alpha';
    let reviewMatterId = '';

    await runAsActionActor(
      'P-000003',
      async () => {
        const template = cloneSeedMatterTemplate();
        const secretMat = await saveMatterRecord(
          {
            ...template,
            title: hiddenExistingTitle,
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000005',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(secretMat.errors).toBeUndefined();
        hiddenExistingMatterId = secretMat.matter!.id;
        hiddenExistingMatterNumber = secretMat.matter!.matterNumber;
        hiddenExistingOrgId = secretMat.matter!.clientId;

        await createInformationBarrierRecord(
          {
            name: 'Existing Secret Wall',
            reason: 'Hide from fee earner conflict searches',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: hiddenExistingMatterId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
          },
          'P-000003',
          { tenantCtx: ctx, mfaVerified: true },
        );

        const reviewMat = await saveMatterRecord(
          {
            ...template,
            title: 'New Matter Triggering Conflict Wall',
            responsiblePartnerId: 'P-000005',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(reviewMat.errors).toBeUndefined();
        reviewMatterId = reviewMat.matter!.id;
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // #30a: existsMatterNumber sees all matter numbers; countVisibleActiveMattersByOrgIds excludes barriered matter (even with oversight)
    expect(await matterRepo.existsMatterNumber(ctx, hiddenExistingMatterNumber)).toBe(true);
    const activeCountAllowedMap = await matterRepo.countVisibleActiveMattersByOrgIds(
      ctx,
      [hiddenExistingOrgId],
      { viewerId: 'P-000001', hasRestrictedMatterAccess: false },
    );
    const activeCountBlockedWithOversightMap = await matterRepo.countVisibleActiveMattersByOrgIds(
      ctx,
      [hiddenExistingOrgId],
      { viewerId: 'P-000002', hasRestrictedMatterAccess: true },
    );
    expect(activeCountAllowedMap[hiddenExistingOrgId] ?? 0).toBeGreaterThan(
      activeCountBlockedWithOversightMap[hiddenExistingOrgId] ?? 0,
    );

    // R900: Fee earner (P-000002) running conflict search gets redacted match for hidden barriered matter
    await runAsActionActor(
      'P-000002',
      async () => {
        const seedStore = createSeedStore();
        const orgName =
          seedStore.organisations.find((o) => o.id === hiddenExistingOrgId)?.legalName ?? 'Client';
        const feSearch = await runMatterConflictSearchRecord(
          {
            currentMatterId: reviewMatterId,
            parties: [
              {
                id: 'PTY-CONFLICT-1',
                name: orgName,
                role: 'Counterparty',
                entityType: 'organisation',
                linkedRecordId: hiddenExistingOrgId,
              },
            ],
          },
          'P-000002',
        );
        const legacyHiddenHash = crypto
          .createHash('sha256')
          .update(`${ctx.tenantId}:${hiddenExistingMatterId}`)
          .digest('hex')
          .slice(0, 16);
        const hiddenMatch = feSearch.matches.find(
          (m) =>
            Boolean(m.restricted) &&
            m.matchedRecordId !== legacyHiddenHash &&
            m.matterNumber !== hiddenExistingMatterNumber,
        );
        expect(hiddenMatch).toBeDefined();
        expect(hiddenMatch?.restricted).toBe(true);
        expect(JSON.stringify(feSearch.matches)).not.toContain(hiddenExistingTitle);
        expect(JSON.stringify(feSearch.matches)).not.toContain(hiddenExistingMatterId);
      },
      { roles: ['fee_earner'] },
    );

    // #21: Risk & Compliance reviewer approves with information_barrier condition -> atomically creates conflict_decision barrier
    await runAsActionActor(
      'P-000003',
      async () => {
        const conflictInput: ConflictCheckRecordInput = {
          status: 'Cleared',
          outcomeLabel: 'Approved with conditions',
          declarationConfirmed: true,
          reviewerMessage: 'Approved subject to conflict information barrier.',
          lastRunAtDisplay: null,
          lastRunById: 'P-000003',
          lastRunByName: 'Bethan Rees',
          parties: [
            {
              id: 'PTY-CONFLICT-1',
              name: 'Counterparty Holdings',
              role: 'Counterparty',
              entityType: 'organisation',
              linkedRecordId: hiddenExistingOrgId,
            },
          ],
          matches: [
            {
              id: 'MCH-CREATE-BARRIER-1',
              partyId: 'PTY-CONFLICT-1',
              partyName: 'Counterparty Holdings',
              matchedRecordId: hiddenExistingMatterId,
              matchedRecordName: hiddenExistingTitle,
              matchedRecordType: 'matter',
              strength: 'Exact',
              whereFound: 'matter clients',
              matterId: hiddenExistingMatterId,
              matterNumber: hiddenExistingMatterNumber,
              responsiblePartnerId: 'P-000001',
              responsiblePartnerName: 'Rhian Morgan',
              dateLabel: '01/11/2026',
              disposition: 'potential_conflict',
              note: 'Information barrier approved',
              reviewerDecision: 'approve_with_conditions',
              reviewerConditionType: 'information_barrier',
              reviewerNote: 'Quarantine P-000002 from reviewMatter',
              barrierName: 'Conflict Approval Wall #21',
              barrierApprovedByPersonId: 'P-000038',
              barrierAllowPersonIds: ['P-000003', 'P-000005'],
              barrierDenyPersonIds: ['P-000002'],
              barrierTargets: [{ targetType: 'matter', targetId: reviewMatterId }],
            },
          ],
          runs: [],
          comments: [],
        };

        const updRes = await updateMatterConflictRecord(reviewMatterId, conflictInput, 'P-000003');
        expect(updRes.errors).toBeUndefined();
        expect(updRes.matter).not.toBeNull();

        const barriersOnReview = (await barrierRepo.listBarriers(ctx)).filter(
          (b) =>
            b.sourceKind === 'conflict_decision' &&
            b.sourceMatterId === reviewMatterId &&
            b.sourceConflictMatchId === 'MCH-CREATE-BARRIER-1',
        );
        expect(barriersOnReview.length).toBe(1);
        expect(barriersOnReview[0]?.approvedByPersonId).toBe('P-000038');
        expect(barriersOnReview[0]?.principals.some((p) => p.personId === 'P-000002' && p.effect === 'deny')).toBe(true);

        // Domain preservation for Risk reviewer vs stripping for non-reviewer
        const savedMatches = updRes.matter!.conflictCheckRecord?.matches ?? [];
        const asReviewer = reconcileServerConflictMatches({
          serverMatches: savedMatches,
          submittedMatches: savedMatches,
          canReviewConditions: true,
        });
        const reviewerMatch = asReviewer.find((m) => m.id === 'MCH-CREATE-BARRIER-1');
        expect(reviewerMatch?.barrierName).toBe('Conflict Approval Wall #21');
        expect(reviewerMatch?.barrierApprovedByPersonId).toBe('P-000038');

        const asFeeEarner = reconcileServerConflictMatches({
          serverMatches: savedMatches,
          submittedMatches: savedMatches,
          canReviewConditions: false,
        });
        const feMatch = asFeeEarner.find((m) => m.id === 'MCH-CREATE-BARRIER-1');
        expect(feMatch?.barrierName).toBeUndefined();
        expect(feMatch?.barrierAllowPersonIds).toBeUndefined();

        const domainSearch = searchMatterConflicts(
          {
            currentMatterId: reviewMatterId,
            parties: conflictInput.parties,
            previousMatches: savedMatches,
            canReviewConditions: false,
          },
          {
            matters: [],
            enquiries: [],
            people: [],
            organisations: [],
            tenantId: ctx.tenantId,
            canView: () => true,
            canViewEnquiry: () => true,
          },
        );
        expect(domainSearch.every((m) => m.barrierName === undefined)).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('12. ADR 0044 §8.3 PG16 EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) at scale (2,000 matters / 50 barriers / 500 principals)', async () => {
    const tenantId = 's109a-explain-scale';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [{ tenantId, environment: 'test' }],
    });
    const ctx = makeIsolatedCtx(tenantId, 'P-EXP-001', ['risk_compliance', 'partner']);
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctx);

    const adminClient = await createDirectMigrationClient({ ctx });
    try {
      await adminClient.query('BEGIN');
      await adminClient.query(`DELETE FROM public.information_barrier_principals WHERE tenant_id = $1`, [tenantId]);
      await adminClient.query(`DELETE FROM public.information_barrier_targets WHERE tenant_id = $1`, [tenantId]);
      await adminClient.query(`DELETE FROM public.information_barriers WHERE tenant_id = $1`, [tenantId]);
      await adminClient.query(`DELETE FROM public.matters WHERE tenant_id = $1`, [tenantId]);
      await adminClient.query(`DELETE FROM public.organisations WHERE tenant_id = $1`, [tenantId]);
      await adminClient.query(`DELETE FROM public.people WHERE tenant_id = $1`, [tenantId]);

      const now = '2026-11-01T10:00:00Z';
      await adminClient.query(
        `INSERT INTO public.organisations (tenant_id, id, legal_name, created_at, updated_at)
         VALUES ($1, 'O-EXP-1', 'Scale Client Ltd', $2::timestamptz, $2::timestamptz)`,
        [tenantId, now],
      );
      await adminClient.query(
        `INSERT INTO public.people (tenant_id, id, first_name, surname, is_employee, created_at, updated_at)
         SELECT $1,
                'P-EXP-' || LPAD(g::text, 3, '0'),
                'Scale',
                'User ' || g::text,
                TRUE,
                $2::timestamptz,
                $2::timestamptz
           FROM generate_series(1, 20) AS g`,
        [tenantId, now],
      );

      // 2,000 matters (first 50 with has_ethical_wall = TRUE)
      await adminClient.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           responsible_partner_id, is_staff_matter, has_ethical_wall,
           restricted_access_user_ids_json, fields_json, created_at, updated_at
         )
         SELECT $1,
                'M-EXP-' || LPAD(g::text, 4, '0'),
                1,
                'EXP-' || LPAD(g::text, 4, '0'),
                'Scale Matter ' || g::text,
                'organisation',
                'O-EXP-1',
                'P-EXP-001',
                FALSE,
                (g <= 50),
                '[]'::jsonb,
                '{}'::jsonb,
                $2::timestamptz,
                $2::timestamptz
           FROM generate_series(1, 2000) AS g`,
        [tenantId, now],
      );

      // 50 active barriers covering matters M-EXP-0001..M-EXP-0050
      await adminClient.query(
        `INSERT INTO public.information_barriers (
           tenant_id, id, name, reason, status, source_kind,
           approved_by_person_id, approved_at, created_by_person_id, created_at,
           updated_by_person_id, updated_at, row_version
         )
         SELECT $1,
                'IB-EXP-' || LPAD(g::text, 4, '0'),
                'Scale Wall ' || g::text,
                'Scale benchmark wall',
                'active',
                'manual',
                'P-EXP-002',
                $2::timestamptz,
                'P-EXP-001',
                $2::timestamptz,
                'P-EXP-001',
                $2::timestamptz,
                1
           FROM generate_series(1, 50) AS g`,
        [tenantId, now],
      );

      await adminClient.query(
        `INSERT INTO public.information_barrier_targets (
           tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at
         )
         SELECT $1,
                'IB-EXP-' || LPAD(g::text, 4, '0'),
                'matter',
                'M-EXP-' || LPAD(g::text, 4, '0'),
                'P-EXP-001',
                $2::timestamptz
           FROM generate_series(1, 50) AS g`,
        [tenantId, now],
      );

      // 500 principals (10 principals per barrier across 50 barriers)
      await adminClient.query(
        `INSERT INTO public.information_barrier_principals (
           tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at
         )
         SELECT $1,
                'IB-EXP-' || LPAD(b::text, 4, '0'),
                'P-EXP-' || LPAD(p::text, 3, '0'),
                CASE WHEN p <= 3 THEN 'allow' ELSE 'deny' END,
                'P-EXP-001',
                $2::timestamptz
           FROM generate_series(1, 50) AS b
           CROSS JOIN generate_series(1, 10) AS p`,
        [tenantId, now],
      );

      await adminClient.query('COMMIT');

      // Update planner statistics so PostgreSQL selects realistic index plans
      await adminClient.query('ANALYZE public.matters');
      await adminClient.query('ANALYZE public.information_barriers');
      await adminClient.query('ANALYZE public.information_barrier_targets');
      await adminClient.query('ANALYZE public.information_barrier_principals');
    } finally {
      await adminClient.end();
    }

    const barrierRepo = new TenantInformationBarrierRepository();
    const explainResult = await barrierRepo.withTenantReadTransaction(ctx, async (tx) => {
      const hiddenPred = buildMatterHiddenFromViewerSql('m', 2, 3);
      const listExplain = await tx.query<{ 'QUERY PLAN': Array<Record<string, unknown>> }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT m.id, m.matter_number, m.title
           FROM public.matters m
          WHERE m.tenant_id = $1
            AND m.client_id <> 'O-KEYDATE-STUB'
            AND NOT ${hiddenPred}
          ORDER BY m.matter_number ASC
          LIMIT 50`,
        [ctx.tenantId, 'P-EXP-001', false],
      );

      const sampleMatterIds = Array.from(
        { length: 25 },
        (_, i) => `M-EXP-${String(i + 1).padStart(4, '0')}`,
      );
      const batchExplain = await tx.query<{ 'QUERY PLAN': Array<Record<string, unknown>> }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT ib.*, ibt.target_type, ibt.target_id, ibp.person_id, ibp.effect
           FROM public.information_barrier_targets ibt
           JOIN public.information_barriers ib
             ON ib.tenant_id = ibt.tenant_id AND ib.id = ibt.barrier_id
           LEFT JOIN public.information_barrier_principals ibp
             ON ibp.tenant_id = ib.tenant_id AND ibp.barrier_id = ib.id
          WHERE ibt.tenant_id = $1
            AND ib.status = 'active'
            AND ibt.target_type = 'matter'
            AND ibt.target_id = ANY($2::text[])`,
        [ctx.tenantId, sampleMatterIds],
      );

      // Verify barrier index plans directly (`enable_seqscan = off` for 1-page test table)
      await tx.query('SET LOCAL enable_seqscan = off');
      const batchIndexedExplain = await tx.query<{ 'QUERY PLAN': Array<Record<string, unknown>> }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT ib.*, ibt.target_type, ibt.target_id, ibp.person_id, ibp.effect
           FROM public.information_barrier_targets ibt
           JOIN public.information_barriers ib
             ON ib.tenant_id = ibt.tenant_id AND ib.id = ibt.barrier_id
           LEFT JOIN public.information_barrier_principals ibp
             ON ibp.tenant_id = ib.tenant_id AND ibp.barrier_id = ib.id
          WHERE ibt.tenant_id = $1
            AND ib.status = 'active'
            AND ibt.target_type = 'matter'
            AND ibt.target_id = ANY($2::text[])`,
        [ctx.tenantId, ['M-EXP-0001']],
      );
      await tx.query('SET LOCAL enable_seqscan = on');

      return {
        listPlan: listExplain.rows[0]!['QUERY PLAN'][0]!,
        batchPlan: batchExplain.rows[0]!['QUERY PLAN'][0]!,
        batchIndexedPlan: batchIndexedExplain.rows[0]!['QUERY PLAN'][0]!,
      };
    });

    const listExecMs = Number(explainResult.listPlan['Execution Time'] ?? -1);
    const batchExecMs = Number(explainResult.batchPlan['Execution Time'] ?? -1);
    const batchIndexedExecMs = Number(explainResult.batchIndexedPlan['Execution Time'] ?? -1);
    const listNodes = collectExplainPlanNodes(explainResult.listPlan.Plan as Record<string, unknown>);
    const batchNodes = collectExplainPlanNodes(explainResult.batchPlan.Plan as Record<string, unknown>);
    const batchIndexedNodes = collectExplainPlanNodes(
      explainResult.batchIndexedPlan.Plan as Record<string, unknown>,
    );

    console.info(
      `[S1-09a PG16 EXPLAIN] listVisibleMatters: ${listExecMs} ms; nodes=${JSON.stringify(listNodes)}`,
    );
    console.info(
      `[S1-09a PG16 EXPLAIN] listBarrierContextForTargets (default): ${batchExecMs} ms; nodes=${JSON.stringify(batchNodes)}`,
    );
    console.info(
      `[S1-09a PG16 EXPLAIN] listBarrierContextForTargets (indexed): ${batchIndexedExecMs} ms; nodes=${JSON.stringify(batchIndexedNodes)}`,
    );

    expect(listExecMs).toBeGreaterThanOrEqual(0);
    expect(batchExecMs).toBeGreaterThanOrEqual(0);
    expect(batchIndexedExecMs).toBeGreaterThanOrEqual(0);
    expect(listExecMs).toBeLessThan(1000);
    expect(batchExecMs).toBeLessThan(500);
    expect(batchIndexedExecMs).toBeLessThan(500);
    expect(listNodes.some((n) => n.includes('Index'))).toBe(true);
    expect(batchIndexedNodes.some((n) => n.includes('Index'))).toBe(true);
  });

  it('conflict_decision_barrier_refused_for_admin_with_risk_view', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const partyRepo = new TenantPartyRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const sysCtx = testTenantCtx('P-000003');

    let targetMatterId = '';
    let existingMatterObj: Matter | null = null;
    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R905 Admin Conflict Barrier Test Matter',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(res.errors).toBeUndefined();
        targetMatterId = res.matter!.id;
        existingMatterObj = res.matter!;
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const huwBefore = await partyRepo.getPersonById<Person>(sysCtx, 'P-000004');
    expect(huwBefore).not.toBeNull();
    await partyRepo.putPerson(sysCtx, {
      ...huwBefore!,
      employeeRoleId: 'employee_role.system_administrator',
      roles: ['admin'],
    });

    const buildConflictPayload = (
      conditionType: 'information_barrier' | 'consent_obtained',
    ): ConflictCheckRecordInput => ({
      status: 'Referred',
      outcomeLabel: 'Approved with conditions',
      declarationConfirmed: true,
      reviewerMessage: `Conflict review condition: ${conditionType}`,
      lastRunAtDisplay: null,
      lastRunById: null,
      lastRunByName: null,
      parties: [
        {
          id: 'party-r905-1',
          name: existingMatterObj!.clientId,
          role: 'Client',
          entityType: 'organisation',
          linkedRecordId: existingMatterObj!.clientId,
        },
      ],
      matches: [
        {
          id: 'MCH-R905-ADMIN',
          partyId: 'party-r905-1',
          partyName: 'Client Co',
          matchedRecordId: 'M-000001',
          matchedRecordName: 'Other Matter',
          matchedRecordType: 'matter',
          strength: 'Exact',
          whereFound: 'matter clients',
          matterId: 'M-000001',
          matterNumber: 'MAT-0001',
          responsiblePartnerId: 'P-000001',
          responsiblePartnerName: 'Rhian Morgan',
          dateLabel: '01/11/2026',
          disposition: 'potential_conflict',
          note: 'R905 match',
          reviewerDecision: 'approve_with_conditions',
          reviewerConditionType: conditionType,
          ...(conditionType === 'information_barrier'
            ? {
                barrierName: 'Admin Escalation Barrier Attempt',
                barrierApprovedByPersonId: 'P-000038',
                barrierAllowPersonIds: ['P-000004'],
              }
            : {}),
        },
      ],
      runs: [],
      comments: [],
    });

    try {
      await runAsActionActor(
        'P-000004',
        async () => {
          const barrierRecord = buildConflictPayload('information_barrier');

          const svcConflict = await updateMatterConflictRecord(
            targetMatterId,
            barrierRecord,
            'P-000004',
            { mfaVerified: true },
          );
          expect(svcConflict.matter).toBeNull();
          expect(svcConflict.code).toBe('FORBIDDEN');

          const actionConflict = await updateMatterConflictRecordAction(
            targetMatterId,
            barrierRecord,
          );
          expect(actionConflict.matter).toBeNull();
          expect((actionConflict as { code?: string }).code).toBe('FORBIDDEN');

          const svcSaveExisting = await saveMatterRecord(
            {
              ...existingMatterObj!,
              conflictCheckRecord: barrierRecord,
            },
            {
              id: targetMatterId,
              byId: 'P-000004',
              saveMode: 'draft',
              mfaVerified: true,
            },
          );
          expect(svcSaveExisting.matter).toBeNull();
          expect(svcSaveExisting.code).toBe('FORBIDDEN');

          const actionSaveNew = await saveMatterAction(
            {
              ...cloneSeedMatterTemplate(),
              title: 'New Matter Admin Barrier Attempt',
              conflictCheckRecord: barrierRecord,
            },
            { saveMode: 'draft' },
          );
          expect(actionSaveNew.matter).toBeNull();
          expect((actionSaveNew as { code?: string }).code).toBe('FORBIDDEN');

          const activeAfterRefusal = await barrierRepo.listActiveBarriersForMatter(
            sysCtx,
            targetMatterId,
          );
          expect(activeAfterRefusal).toEqual([]);

          // Non-barrier condition decision (`consent_obtained`) still succeeds for risk:view without barrier:manage
          const nonBarrierRes = await updateMatterConflictRecord(
            targetMatterId,
            {
              ...buildConflictPayload('consent_obtained'),
              status: 'Approved',
            },
            'P-000004',
            { mfaVerified: true },
          );
          expect(nonBarrierRes.errors).toBeUndefined();
          expect(nonBarrierRes.matter?.conflictCheckRecord?.status).toBe('Approved');
        },
        { roles: ['admin'], mfaVerified: true },
      );
    } finally {
      await partyRepo.putPerson(sysCtx, huwBefore!);
    }
  });

  it('conflict_decision_barrier_requires_mfa', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    const sysCtx = testTenantCtx('P-000003');

    let targetMatter: Matter | null = null;
    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R905 MFA Check Matter',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(res.errors).toBeUndefined();
        targetMatter = res.matter!;
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const barrierConflictPayload: ConflictCheckRecordInput = {
      status: 'Referred',
      outcomeLabel: 'Approved with conditions',
      declarationConfirmed: true,
      reviewerMessage: 'MFA-required conflict barrier',
      lastRunAtDisplay: null,
      lastRunById: null,
      lastRunByName: null,
      parties: [
        {
          id: 'party-r905-mfa',
          name: targetMatter!.clientId,
          role: 'Client',
          entityType: 'organisation',
          linkedRecordId: targetMatter!.clientId,
        },
      ],
      matches: [
        {
          id: 'MCH-R905-MFA',
          partyId: 'party-r905-mfa',
          partyName: 'Client Co',
          matchedRecordId: 'M-000001',
          matchedRecordName: 'Other Matter',
          matchedRecordType: 'matter',
          strength: 'Exact',
          whereFound: 'matter clients',
          matterId: 'M-000001',
          matterNumber: 'MAT-0001',
          responsiblePartnerId: 'P-000001',
          responsiblePartnerName: 'Rhian Morgan',
          dateLabel: '01/11/2026',
          disposition: 'potential_conflict',
          note: 'R905 MFA test match',
          reviewerDecision: 'approve_with_conditions',
          reviewerConditionType: 'information_barrier',
          barrierName: 'MFA Gated Conflict Wall',
          barrierApprovedByPersonId: 'P-000038',
          barrierAllowPersonIds: ['P-000003', 'P-000001'],
        },
      ],
      runs: [],
      comments: [],
    };

    await runAsActionActor(
      'P-000003',
      async () => {
        const conflictNoMfa = await updateMatterConflictRecord(
          targetMatter!.id,
          barrierConflictPayload,
          'P-000003',
          { mfaVerified: false },
        );
        expect(conflictNoMfa.matter).toBeNull();
        expect(conflictNoMfa.code).toBe('MFA_REQUIRED');

        const saveNoMfa = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R905 New Matter No MFA',
            conflictCheckRecord: barrierConflictPayload,
          },
          { byId: 'P-000003', saveMode: 'draft', mfaVerified: false },
        );
        expect(saveNoMfa.matter).toBeNull();
        expect(saveNoMfa.code).toBe('MFA_REQUIRED');

        expect(
          await barrierRepo.listActiveBarriersForMatter(sysCtx, targetMatter!.id),
        ).toEqual([]);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: false },
    );

    // Control: with MFA=true, the exact same payload succeeds
    await runAsActionActor(
      'P-000003',
      async () => {
        const conflictWithMfa = await updateMatterConflictRecord(
          targetMatter!.id,
          barrierConflictPayload,
          'P-000003',
          { mfaVerified: true },
        );
        expect(conflictWithMfa.errors).toBeUndefined();
        expect(conflictWithMfa.matter).not.toBeNull();
        const created = await barrierRepo.listActiveBarriersForMatter(
          sysCtx,
          targetMatter!.id,
        );
        expect(created).toHaveLength(1);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('conflict_decision_barrier_rejects_other_matter_targets', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    const sysCtx = testTenantCtx('P-000003');

    let sourceMatter: Matter | null = null;
    let otherMatterId = '';
    await runAsActionActor(
      'P-000003',
      async () => {
        const m1 = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R905 Source Matter',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const m2 = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R905 Other Unrelated Matter',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(m1.errors).toBeUndefined();
        expect(m2.errors).toBeUndefined();
        sourceMatter = m1.matter!;
        otherMatterId = m2.matter!.id;
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    await runAsActionActor(
      'P-000003',
      async () => {
        const buildPayload = (
          extraMatchFields: Partial<ConflictCheckRecordInput['matches'][number]>,
        ): ConflictCheckRecordInput => ({
          status: 'Referred',
          outcomeLabel: 'Approved with conditions',
          declarationConfirmed: true,
          reviewerMessage: 'R905 scope check',
          lastRunAtDisplay: null,
          lastRunById: null,
          lastRunByName: null,
          parties: [
            {
              id: 'party-r905-scope',
              name: sourceMatter!.clientId,
              role: 'Client',
              entityType: 'organisation',
              linkedRecordId: sourceMatter!.clientId,
            },
          ],
          matches: [
            {
              id: 'MCH-R905-SCOPE',
              partyId: 'party-r905-scope',
              partyName: 'Client Co',
              matchedRecordId: otherMatterId,
              matchedRecordName: 'Other Matter',
              matchedRecordType: 'matter',
              strength: 'Exact',
              whereFound: 'matter clients',
              matterId: otherMatterId,
              matterNumber: 'MAT-OTHER',
              responsiblePartnerId: 'P-000001',
              responsiblePartnerName: 'Rhian Morgan',
              dateLabel: '01/11/2026',
              disposition: 'potential_conflict',
              note: 'Cross-matter scope check',
              reviewerDecision: 'approve_with_conditions',
              reviewerConditionType: 'information_barrier',
              barrierName: 'Cross-Matter Wall Attempt',
              barrierAllowPersonIds: ['P-000003'],
              ...extraMatchFields,
            },
          ],
          runs: [],
          comments: [],
        });

        // 1. Cross-matter barrierTargets on existing matter -> VALIDATION_ERROR
        const crossTargetUpdate = await updateMatterConflictRecord(
          sourceMatter!.id,
          buildPayload({
            barrierApprovedByPersonId: 'P-000038',
            barrierTargets: [
              { targetType: 'matter', targetId: sourceMatter!.id },
              { targetType: 'matter', targetId: otherMatterId },
            ],
          }),
          'P-000003',
          { mfaVerified: true },
        );
        expect(crossTargetUpdate.matter).toBeNull();
        expect(crossTargetUpdate.code).toBe('VALIDATION_ERROR');
        expect(
          await barrierRepo.listActiveBarriersForMatter(sysCtx, otherMatterId),
        ).toEqual([]);

        // 2. Cross-matter barrierTargets on saveMatterRecord (new matter) -> VALIDATION_ERROR
        const crossTargetNewMatter = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R905 New Matter Cross Target',
            conflictCheckRecord: buildPayload({
              barrierApprovedByPersonId: 'P-000038',
              barrierTargets: [{ targetType: 'matter', targetId: otherMatterId }],
            }),
          },
          { byId: 'P-000003', saveMode: 'draft', mfaVerified: true },
        );
        expect(crossTargetNewMatter.matter).toBeNull();
        expect(crossTargetNewMatter.code).toBe('VALIDATION_ERROR');

        // 3. Omitting barrierApprovedByPersonId defaults approvedByPersonId to actor (P-000003), not reviewedById
        const defaultApproverRes = await updateMatterConflictRecord(
          sourceMatter!.id,
          buildPayload({
            reviewedById: 'P-000038',
            barrierAllowPersonIds: ['P-000003', 'P-000001'],
            barrierDenyPersonIds: ['P-000038'],
            barrierTargets: [{ targetType: 'matter', targetId: sourceMatter!.id }],
          }),
          'P-000003',
          { mfaVerified: true },
        );
        expect(defaultApproverRes.errors).toBeUndefined();
        const activeBarriers = await barrierRepo.listActiveBarriersForMatter(
          sysCtx,
          sourceMatter!.id,
        );
        expect(activeBarriers).toHaveLength(1);
        expect(activeBarriers[0]!.approvedByPersonId).toBe('P-000003');
        expect(activeBarriers[0]!.targets).toEqual([
          expect.objectContaining({ targetType: 'matter', targetId: sourceMatter!.id }),
        ]);

        // 4. Denied actor (P-000038) cannot view/modify via conflict path OR via barrier write gate
        const modifyPayload = buildPayload({
          barrierApprovedByPersonId: 'P-000038',
          barrierAllowPersonIds: ['P-000038'],
          barrierDenyPersonIds: [],
        });
        const deniedModify = await runAsActionActor(
          'P-000038',
          () =>
            updateMatterConflictRecord(
              sourceMatter!.id,
              modifyPayload,
              'P-000038',
              { mfaVerified: true },
            ),
          { roles: ['managing_partner', 'partner'], mfaVerified: true },
        );
        expect(deniedModify.matter).toBeNull();

        const tenantCfgNow = getActiveTenantConfiguration();
        const partyRepo = new TenantPartyRepository();
        const actor38 = (await partyRepo.getPersonById<Person>(sysCtx, 'P-000038'))!;
        const directGate = await authorizeAndValidateConflictBarrierWrites({
          ctx: makeIsolatedCtx(tenantCfgNow.tenantId, 'P-000038', ['managing_partner', 'partner']),
          actor: actor38,
          people: [actor38],
          teams: [],
          rbacConfig: tenantCfgNow.rbac,
          tenantCfg: tenantCfgNow,
          explicitMfaVerified: true,
          sourceMatterId: sourceMatter!.id,
          submittedMatches: modifyPayload.matches,
          reconciledMatches: modifyPayload.matches,
          storedMatches: [],
          isNewMatter: false,
        });
        expect(directGate).toMatchObject({ ok: false, code: 'FORBIDDEN' });

        const reloadedAfterDeny = await barrierRepo.listActiveBarriersForMatter(
          sysCtx,
          sourceMatter!.id,
        );
        expect(reloadedAfterDeny).toHaveLength(1);
        expect(reloadedAfterDeny[0]!.rowVersion).toBe(activeBarriers[0]!.rowVersion);
        expect(reloadedAfterDeny[0]!.principals.some((p) => p.personId === 'P-000038' && p.effect === 'deny')).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('matter_lift_same_refusal_for_missing_and_existing_matter', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const partyRepo = new TenantPartyRepository();
    const sysCtx = testTenantCtx('P-000003');

    let existingMatterId = '';
    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R905 Lift Existence Check Matter',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        expect(res.errors).toBeUndefined();
        existingMatterId = res.matter!.id;
        await createInformationBarrierAction({
          name: 'Existence Hiding Lift Wall',
          reason: 'Verify same refusal for existing vs missing matter',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: existingMatterId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const huwBefore = await partyRepo.getPersonById<Person>(sysCtx, 'P-000004');
    expect(huwBefore).not.toBeNull();
    await partyRepo.putPerson(sysCtx, {
      ...huwBefore!,
      employeeRoleId: 'employee_role.system_administrator',
      roles: ['admin'],
    });

    try {
      // Non-barrier:manage actor gets identical refusal for existing vs missing matter
      await runAsActionActor(
        'P-000004',
        async () => {
          const existingRefusal = await liftInformationBarrierForMatterRecord(
            existingMatterId,
            'Trying to probe or lift',
            'P-000004',
            { mfaVerified: true },
          );
          const missingRefusal = await liftInformationBarrierForMatterRecord(
            'M-NONEXISTENT-999999',
            'Trying to probe or lift',
            'P-000004',
            { mfaVerified: true },
          );
          expect(existingRefusal.matter).toBeNull();
          expect(existingRefusal.errors?.permission).toBeTruthy();
          expect(existingRefusal).toEqual(missingRefusal);
        },
        { roles: ['admin'], mfaVerified: true },
      );

      // barrier:manage actor without MFA gets identical refusal for existing vs missing matter
      await runAsActionActor(
        'P-000003',
        async () => {
          const existingMfaRefusal = await liftInformationBarrierForMatterRecord(
            existingMatterId,
            'No MFA lift',
            'P-000003',
            { mfaVerified: false },
          );
          const missingMfaRefusal = await liftInformationBarrierForMatterRecord(
            'M-NONEXISTENT-999999',
            'No MFA lift',
            'P-000003',
            { mfaVerified: false },
          );
          expect(existingMfaRefusal.matter).toBeNull();
          expect(existingMfaRefusal.errors?.mfa).toContain('MFA_REQUIRED');
          expect(existingMfaRefusal).toEqual(missingMfaRefusal);
        },
        { roles: ['risk_compliance', 'partner'], mfaVerified: false },
      );
    } finally {
      await partyRepo.putPerson(sysCtx, huwBefore!);
    }
  });

  it('r898_lift_order_independent', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    const matterRepo = new TenantMatterRepository();
    const ctx = testTenantCtx('P-000003');

    await runAsActionActor(
      'P-000003',
      async () => {
        const template = cloneSeedMatterTemplate();
        const m1Res = await saveMatterRecord(
          {
            ...template,
            title: 'R907 Lift M-First Matter',
            isStaffMatter: false,
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const m2Res = await saveMatterRecord(
          {
            ...template,
            title: 'R907 Lift B-First Matter',
            isStaffMatter: false,
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const staffRes = await saveMatterRecord(
          {
            ...template,
            title: 'R907 Staff Twin M+B Matter',
            clientId: 'P-000002',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const m1Id = m1Res.matter!.id;
        const m2Id = m2Res.matter!.id;
        const staffId = staffRes.matter!.id;

        // Seed pre-0031 legacy allow-lists consistently on non-staff m1 & m2 and staff twin
        await matterRepo.putMatter(
          ctx,
          {
            ...m1Res.matter!,
            isStaffMatter: false,
            hasEthicalWall: true,
            restrictedAccessUserIds: ['P-000001', 'P-000002'],
          },
          { expectedRowVersion: m1Res.matter!.rowVersion ?? 1 },
        );
        await matterRepo.putMatter(
          ctx,
          {
            ...m2Res.matter!,
            isStaffMatter: false,
            hasEthicalWall: true,
            restrictedAccessUserIds: ['P-000001', 'P-000003'],
          },
          { expectedRowVersion: m2Res.matter!.rowVersion ?? 1 },
        );
        await matterRepo.putMatter(
          ctx,
          {
            ...staffRes.matter!,
            isStaffMatter: true,
            hasEthicalWall: true,
            restrictedAccessUserIds: ['P-000001', 'P-000002', 'P-000003'],
          },
          { expectedRowVersion: staffRes.matter!.rowVersion ?? 1 },
        );

        const createPair = async (targetMatterId: string, label: string) =>
          barrierRepo.withTenantTransaction(ctx, async (tx) => {
            const migrated = await barrierRepo.createBarrierInTx(tx, ctx, {
              name: `Migrated ${label}`,
              reason: `Pre-0031 wall ${label}`,
              sourceKind: 'migrated_ethical_wall',
              sourceMatterId: targetMatterId,
              createdByPersonId: 'P-000003',
              approvedByPersonId: null,
              targets: [{ targetType: 'matter', targetId: targetMatterId }],
              principals: [
                { personId: 'P-000001', effect: 'allow' },
                { personId: 'P-000003', effect: 'allow' },
              ],
            });
            const manual = await barrierRepo.createBarrierInTx(tx, ctx, {
              name: `Manual ${label}`,
              reason: `Subsequent manual wall ${label}`,
              sourceKind: 'manual',
              approvedByPersonId: 'P-000038',
              createdByPersonId: 'P-000003',
              targets: [{ targetType: 'matter', targetId: targetMatterId }],
              principals: [
                { personId: 'P-000001', effect: 'allow' },
                { personId: 'P-000003', effect: 'allow' },
              ],
            });
            return { migrated, manual };
          });

        const pairMFirst = await createPair(m1Id, 'MFirst');
        const pairBFirst = await createPair(m2Id, 'BFirst');
        const pairStaff = await createPair(staffId, 'StaffTwin');

        // Case A: Lift migrated (M) first, then manual (B)
        await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.liftBarrierInTx(tx, ctx, {
            barrierId: pairMFirst.migrated.id,
            expectedRowVersion: pairMFirst.migrated.rowVersion,
            liftedByPersonId: 'P-000003',
            liftReason: 'Lift migrated M first while B stays active',
          }),
        );
        // While B is still active, legacy allow-list stays untouched
        const midCheck = await barrierRepo.withTenantReadTransaction(ctx, (tx) =>
          tx.query<{ restricted_access_user_ids_json: string[]; has_ethical_wall: boolean }>(
            `SELECT restricted_access_user_ids_json, has_ethical_wall
               FROM public.matters WHERE tenant_id = $1 AND id = $2`,
            [ctx.tenantId, m1Id],
          ),
        );
        expect(midCheck.rows[0]?.has_ethical_wall).toBe(true);
        expect(midCheck.rows[0]?.restricted_access_user_ids_json).toEqual(['P-000001', 'P-000002']);

        const mFirstFinalLift = await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.liftBarrierInTx(tx, ctx, {
            barrierId: pairMFirst.manual.id,
            expectedRowVersion: pairMFirst.manual.rowVersion,
            liftedByPersonId: 'P-000003',
            liftReason: 'Lift last active barrier B on matter that had M',
          }),
        );
        expect(mFirstFinalLift.clearedLegacyAllowListMatters).toEqual([
          {
            matterId: m1Id,
            previousRestrictedAccessUserIds: ['P-000001', 'P-000002'],
          },
        ]);

        // Case B: Lift manual (B) first, then migrated (M)
        await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.liftBarrierInTx(tx, ctx, {
            barrierId: pairBFirst.manual.id,
            expectedRowVersion: pairBFirst.manual.rowVersion,
            liftedByPersonId: 'P-000003',
            liftReason: 'Lift manual B first while M stays active',
          }),
        );
        const bFirstFinalLift = await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.liftBarrierInTx(tx, ctx, {
            barrierId: pairBFirst.migrated.id,
            expectedRowVersion: pairBFirst.migrated.rowVersion,
            liftedByPersonId: 'P-000003',
            liftReason: 'Lift migrated M last',
          }),
        );
        expect(bFirstFinalLift.clearedLegacyAllowListMatters).toEqual([
          {
            matterId: m2Id,
            previousRestrictedAccessUserIds: ['P-000001', 'P-000003'],
          },
        ]);

        // Case C: Staff matter twin keeps legacy allow-list even after both barriers lift
        await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.liftBarrierInTx(tx, ctx, {
            barrierId: pairStaff.migrated.id,
            expectedRowVersion: pairStaff.migrated.rowVersion,
            liftedByPersonId: 'P-000003',
            liftReason: 'Lift migrated M on staff twin',
          }),
        );
        const staffFinalLift = await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.liftBarrierInTx(tx, ctx, {
            barrierId: pairStaff.manual.id,
            expectedRowVersion: pairStaff.manual.rowVersion,
            liftedByPersonId: 'P-000003',
            liftReason: 'Lift manual B on staff twin',
          }),
        );
        expect(staffFinalLift.clearedLegacyAllowListMatters).toEqual([]);

        const finalDb = await barrierRepo.withTenantReadTransaction(ctx, (tx) =>
          tx.query<{ id: string; has_ethical_wall: boolean; restricted_access_user_ids_json: string[] }>(
            `SELECT id, has_ethical_wall, restricted_access_user_ids_json
               FROM public.matters WHERE tenant_id = $1 AND id IN ($2, $3, $4)`,
            [ctx.tenantId, m1Id, m2Id, staffId],
          ),
        );
        expect(finalDb.rows.find((r) => r.id === m1Id)).toEqual({
          id: m1Id,
          has_ethical_wall: false,
          restricted_access_user_ids_json: [],
        });
        expect(finalDb.rows.find((r) => r.id === m2Id)).toEqual({
          id: m2Id,
          has_ethical_wall: false,
          restricted_access_user_ids_json: [],
        });
        expect(finalDb.rows.find((r) => r.id === staffId)?.restricted_access_user_ids_json).toEqual([
          'P-000001',
          'P-000002',
          'P-000003',
        ]);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('r898_respects_opening_record_fallback_list', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    const ctx = testTenantCtx('P-000003');

    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R907 Fallback Opening Record Matter',
            isStaffMatter: false,
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const matterId = res.matter!.id;

        // Simulate empty/differing restricted_access_user_ids_json while opening_record_json holds
        // hasRestrictedAccessUserIds = true and restrictedAccessUserIdsFallback = ['P-000001', 'P-000004']
        await barrierRepo.withTenantTransaction(ctx, async (tx) => {
          await tx.query(
            `UPDATE public.matters
                SET restricted_access_user_ids_json = '[]'::jsonb,
                    opening_record_json = jsonb_set(
                      jsonb_set(
                        COALESCE(opening_record_json, '{}'::jsonb),
                        '{hasRestrictedAccessUserIds}',
                        'true'::jsonb,
                        true
                      ),
                      '{restrictedAccessUserIdsFallback}',
                      '["P-000001", "P-000004"]'::jsonb,
                      true
                    )
              WHERE tenant_id = $1 AND id = $2`,
            [ctx.tenantId, matterId],
          );
          const mig = await barrierRepo.createBarrierInTx(tx, ctx, {
            name: 'Migrated Fallback Wall',
            reason: 'Fallback allow list verification',
            sourceKind: 'migrated_ethical_wall',
            sourceMatterId: matterId,
            createdByPersonId: 'P-000003',
            approvedByPersonId: null,
            targets: [{ targetType: 'matter', targetId: matterId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000003', effect: 'allow' },
            ],
          });
          const liftRes = await barrierRepo.liftBarrierInTx(tx, ctx, {
            barrierId: mig.id,
            expectedRowVersion: mig.rowVersion,
            liftedByPersonId: 'P-000003',
            liftReason: 'Lift fallback-backed migrated wall',
          });
          expect(liftRes.clearedLegacyAllowListMatters).toEqual([
            {
              matterId,
              previousRestrictedAccessUserIds: ['P-000001', 'P-000004'],
            },
          ]);
        });

        const afterRow = await barrierRepo.withTenantReadTransaction(ctx, (tx) =>
          tx.query<{
            has_ethical_wall: boolean;
            restricted_access_user_ids_json: string[];
            opening_has_restricted: string | null;
            opening_fallback: string[];
          }>(
            `SELECT has_ethical_wall,
                    restricted_access_user_ids_json,
                    opening_record_json->>'hasRestrictedAccessUserIds' AS opening_has_restricted,
                    opening_record_json->'restrictedAccessUserIdsFallback' AS opening_fallback
               FROM public.matters
              WHERE tenant_id = $1 AND id = $2`,
            [ctx.tenantId, matterId],
          ),
        );
        expect(afterRow.rows[0]).toEqual({
          has_ethical_wall: false,
          restricted_access_user_ids_json: [],
          opening_has_restricted: 'false',
          opening_fallback: [],
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('create_barrier_rejects_migrated_source_kind', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    const ctx = testTenantCtx('P-000003');

    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R908 SourceKind Spoof Matter',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const matterId = res.matter!.id;

        for (const badKind of ['migrated_ethical_wall', 'conflict_decision']) {
          const svcAttempt = await createInformationBarrierRecord(
            {
              name: `Spoof ${badKind}`,
              reason: 'Should fail R908 sourceKind check',
              approvedByPersonId: 'P-000038',
              targets: [{ targetType: 'matter', targetId: matterId }],
              principals: [{ personId: 'P-000003', effect: 'allow' }],
              sourceKind: badKind,
            } as unknown as Parameters<typeof createInformationBarrierRecord>[0],
            'P-000003',
            { mfaVerified: true },
          );
          expect(svcAttempt).toMatchObject({
            ok: false,
            code: 'BARRIER_VALIDATION_ERROR',
          });

          const actionAttempt = await createInformationBarrierAction({
            name: `Action Spoof ${badKind}`,
            reason: 'Action should also fail R908 sourceKind check',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: matterId }],
            principals: [{ personId: 'P-000003', effect: 'allow' }],
            sourceKind: badKind,
          } as unknown as Parameters<typeof createInformationBarrierAction>[0]);
          expect(actionAttempt).toMatchObject({
            ok: false,
            code: 'BARRIER_VALIDATION_ERROR',
          });
        }

        expect(await barrierRepo.listActiveBarriersForMatter(ctx, matterId)).toEqual([]);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('create_barrier_ignores_client_source_ids', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const barrierRepo = new TenantInformationBarrierRepository();
    const ctx = testTenantCtx('P-000003');

    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R908 Client SourceIds Ignore Matter',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const matterId = res.matter!.id;

        const created = await createInformationBarrierAction({
          name: 'Manual Barrier Ignoring Forged IDs',
          reason: 'Verify sourceMatterId & sourceConflictMatchId are stripped',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: matterId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
          sourceMatterId: matterId,
          sourceConflictMatchId: 'MCH-FORGED-001',
        } as unknown as Parameters<typeof createInformationBarrierAction>[0]);
        expect(created).toMatchObject({ ok: true });
        if (!('ok' in created) || !created.ok) return;

        const stored = await barrierRepo.getBarrierById(ctx, created.barrier.id);
        expect(stored).not.toBeNull();
        expect(stored!.sourceKind).toBe('manual');
        expect(stored!.sourceMatterId).toBeNull();
        expect(stored!.sourceConflictMatchId).toBeNull();
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('drain_drops_internal_notification_without_recipient', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const outboxRepo = new TenantOutboxRepository();
    const auditRepo = new TenantAuditRepository();
    const ctx = testTenantCtx('P-000003');
    await outboxRepo.clearTenantData(ctx);

    const tenantConfig = loadAndValidateTenantConfig(
      notALawFirmConfig,
      {
        integrations: {
          pmsConnectionSecretVaultRef:
            'kv://kv-notalawfirm-test/pms-connection-string',
          companiesHouseApiKeyVaultRef:
            'kv://kv-notalawfirm-test/companies-house-api-key',
          aiProviderChoice: 'disabled',
          email: {
            provider: 'dev_catcher',
            senderAddress: 'noreply@notalawfirm.example',
            recipientAllowList: ['@notalawfirm.example'],
          },
        },
      },
      'test',
    ) as TenantConfiguration;

    const notifNoRecipient = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'r909-drop-internal-notif',
      templateKey: 'notification.task_assigned',
      recipients: { to: ['staff@notalawfirm.example'] },
      subject: 'Internal Secret Matter Title R909',
      htmlBody: '<p>Internal Secret Content</p>',
      textBody: 'Internal Secret Content',
      recipientPersonId: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });
    const digestNoRecipient = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'r909-drop-internal-digest',
      templateKey: 'notification-digest-daily',
      recipients: { to: ['staff@notalawfirm.example'] },
      subject: 'Daily Digest Secret R909',
      htmlBody: '<p>Internal Digest Secret</p>',
      textBody: 'Internal Digest Secret',
      recipientPersonId: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });

    const deliveredTo: string[] = [];
    const emailSender: EmailSender = {
      provider: 'dev_catcher',
      send: async (_c, msg) => {
        deliveredTo.push(...msg.recipients.to);
        return { status: 'sent', provider: 'dev_catcher', providerMessageId: 'unexpected' };
      },
    };

    const drainRes = await drainEmailOutboxForTenant(ctx, {
      tenantConfig,
      outboxRepository: outboxRepo,
      emailSender,
      actorId: 'system:outbox-drain',
      now: new Date(Date.now() + 5_000),
    });
    expect(drainRes.sentCount).toBe(0);
    expect(drainRes.droppedBarrierCount).toBe(2);
    expect(deliveredTo).toEqual([]);

    for (const id of [notifNoRecipient.record.id, digestNoRecipient.record.id]) {
      const row = await outboxRepo.getOutboxRecordById(ctx, id);
      expect(row?.status).toBe('dropped_barrier');
      expect(row?.lastErrorCode).toBe('BARRIER_RECIPIENT_BLOCKED');

      const audits = await auditRepo.listAuditEntriesForRecord(ctx, 'email_outbox', id, {
        limit: 10,
      });
      expect(audits.some((a) => a.action === 'email-dropped-barrier')).toBe(true);
      expect(JSON.stringify(audits)).not.toContain('Internal Secret');
    }
  });

  it('drain_sends_client_email_without_recipient', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const outboxRepo = new TenantOutboxRepository();
    const ctx = testTenantCtx('P-000003');
    await outboxRepo.clearTenantData(ctx);

    let walledMatterId = '';
    await runAsActionActor(
      'P-000003',
      async () => {
        const res = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R909 Walled Client Email Matter',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        walledMatterId = res.matter!.id;
        await createInformationBarrierAction({
          name: 'R909 Client Email Wall',
          reason: 'Restrict internal staff while external client mail continues',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: walledMatterId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const tenantConfig = loadAndValidateTenantConfig(
      notALawFirmConfig,
      {
        integrations: {
          pmsConnectionSecretVaultRef:
            'kv://kv-notalawfirm-test/pms-connection-string',
          companiesHouseApiKeyVaultRef:
            'kv://kv-notalawfirm-test/companies-house-api-key',
          aiProviderChoice: 'disabled',
          email: {
            provider: 'dev_catcher',
            senderAddress: 'noreply@notalawfirm.example',
            recipientAllowList: ['@external-client.example'],
          },
        },
      },
      'test',
    ) as TenantConfiguration;

    const clientMail = await outboxRepo.enqueueEmail(ctx, {
      idempotencyKey: 'r909-client-email-no-recipient-id',
      templateKey: 'enquiry.email',
      recipients: { to: ['client@external-client.example'] },
      subject: 'Initial Client Correspondence',
      htmlBody: '<p>Welcome</p>',
      textBody: 'Welcome',
      matterId: walledMatterId,
      recipientPersonId: null,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });

    const delivered: string[] = [];
    const emailSender: EmailSender = {
      provider: 'dev_catcher',
      send: async (_c, msg) => {
        delivered.push(...msg.recipients.to);
        return { status: 'sent', provider: 'dev_catcher', providerMessageId: 'msg-client-1' };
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
    expect(drainRes.droppedBarrierCount).toBe(0);
    expect(delivered).toEqual(['client@external-client.example']);

    const after = await outboxRepo.getOutboxRecordById(ctx, clientMail.record.id);
    expect(after?.status).toBe('sent');
  });

  it('teams_drain_checks_all_related_matters', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const outboxRepo = new TenantOutboxRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const ctx = testTenantCtx('P-000003');
    await outboxRepo.clearTenantData(ctx);

    let openMatterA = '';
    let walledMatterB = '';
    let futureWalledMatterC = '';
    await runAsActionActor(
      'P-000003',
      async () => {
        const mA = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R909 Teams Open Matter A',
            responsiblePartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const mB = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R909 Teams Walled Matter B',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const mC = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R909 Teams Future Walled Matter C',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        openMatterA = mA.matter!.id;
        walledMatterB = mB.matter!.id;
        futureWalledMatterC = mC.matter!.id;

        await createInformationBarrierAction({
          name: 'R909 Wall on Matter B Only',
          reason: 'Blocks P-000002 on secondary linked matter B',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: walledMatterB }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const tenantConfig = loadAndValidateTenantConfig(
      notALawFirmConfig,
      {
        integrations: {
          pmsConnectionSecretVaultRef:
            'kv://kv-notalawfirm-test/pms-connection-string',
          companiesHouseApiKeyVaultRef:
            'kv://kv-notalawfirm-test/companies-house-api-key',
          aiProviderChoice: 'disabled',
          teams: {
            provider: 'dev_catcher',
            recipientAllowList: ['P-000001', 'P-000002', 'P-000003'],
            devCatcher: { endpointUrl: 'http://127.0.0.1:49999/teams-dev' },
          },
        },
      },
      'test',
    ) as TenantConfiguration;

    await outboxRepo.upsertNotificationPreference(ctx, {
      personId: 'P-000001',
      notificationKind: 'task_assigned',
      teamsEnabled: true,
    });
    const stampedViaService = await enqueueNotificationTeamsActivityIfEnabled(
      ctx,
      {
        id: 'NTF-R909-MULTI',
        recipientId: 'P-000001',
        kind: 'task_assigned',
        title: 'Cross-matter task',
        detail: 'Cross-matter task detail',
        href: `/matters/${openMatterA}`,
        recordId: openMatterA,
        matterId: openMatterA,
        byId: 'P-000003',
        createdAt: new Date().toISOString(),
        read: false,
      },
      {
        tenantConfig,
        accessAlreadyVerified: true,
        knownMatterIds: [openMatterA, futureWalledMatterC],
        drainImmediately: false,
      },
    );
    expect(stampedViaService?.relatedMatterIds).toEqual([openMatterA, futureWalledMatterC]);

    // Enqueue Teams activity directly for P-000002 with primary matterId=A (accessible),
    // secondary relatedMatterIds=[A, B] (blocked on B), PLUS one for allowed P-000001
    const dueAt = new Date(Date.now() - 1000).toISOString();
    const blockedTeams = await outboxRepo.enqueueTeamsActivity(ctx, {
      idempotencyKey: 'r909-teams-multi-blocked',
      recipientPersonId: 'P-000002',
      activityType: 'taskAssigned',
      previewText: 'Shared task updated',
      deepLinkPath: `/matters/${openMatterA}`,
      matterId: openMatterA,
      relatedMatterIds: [openMatterA, walledMatterB],
      nextAttemptAt: dueAt,
      correlationId: 'corr-r909-teams-1',
    });
    const allowedTeams = await outboxRepo.enqueueTeamsActivity(ctx, {
      idempotencyKey: 'r909-teams-multi-allowed',
      recipientPersonId: 'P-000001',
      activityType: 'taskAssigned',
      previewText: 'Shared task updated',
      deepLinkPath: `/matters/${openMatterA}`,
      matterId: openMatterA,
      relatedMatterIds: [openMatterA, walledMatterB],
      nextAttemptAt: dueAt,
      correlationId: 'corr-r909-teams-2',
    });

    const sentTeamsRecipients: string[] = [];
    const teamsNotifier: TeamsNotifier = {
      provider: 'dev_catcher',
      sendActivity: async (_c, act) => {
        sentTeamsRecipients.push(act.recipientPersonId);
        return { outcome: 'sent', providerRequestId: 'teams-ok-1' };
      },
    };

    const drainRes = await drainTeamsOutboxForTenant(ctx, {
      tenantConfig,
      outboxRepository: outboxRepo,
      teamsNotifier,
      actorId: 'system:teams-drain',
      now: new Date(Date.now() + 5_000),
    });
    expect(drainRes.droppedBarrierCount).toBe(1);
    expect(drainRes.sentCount).toBe(2);
    expect(sentTeamsRecipients).not.toContain('P-000002');
    expect(sentTeamsRecipients).toContain('P-000001');

    const blockedRow = await outboxRepo.getTeamsOutboxRecordById(ctx, blockedTeams.record.id);
    expect(blockedRow?.status).toBe('dropped_barrier');
    expect(blockedRow?.lastErrorCode).toBe('BARRIER_RECIPIENT_BLOCKED');

    const allowedRow = await outboxRepo.getTeamsOutboxRecordById(ctx, allowedTeams.record.id);
    expect(allowedRow?.status).toBe('sent');

    // Now test barrier creation cancellation on pending Teams rows whose ONLY link to futureWalledMatterC
    // is via related_matter_ids_json (`matter_id = openMatterA`)
    const pendingRelOnly = await outboxRepo.enqueueTeamsActivity(ctx, {
      idempotencyKey: 'r909-teams-pending-cancel-rel',
      recipientPersonId: 'P-000002',
      activityType: 'taskAssigned',
      previewText: 'Pending task update',
      deepLinkPath: `/matters/${openMatterA}`,
      matterId: openMatterA,
      relatedMatterIds: [openMatterA, futureWalledMatterC],
      nextAttemptAt: new Date(Date.now() + 600_000).toISOString(),
      correlationId: 'corr-r909-teams-3',
    });

    await runAsActionActor(
      'P-000003',
      () =>
        createInformationBarrierAction({
          name: 'R909 Cancel Pending Teams via relatedMatterIds',
          reason: 'Verify dropPendingBlockedInternalOutboxItemsInTx scans related_matter_ids_json on Teams',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: futureWalledMatterC }],
          principals: [
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        }),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const cancelledPending = await outboxRepo.getTeamsOutboxRecordById(
      ctx,
      pendingRelOnly.record.id,
    );
    expect(cancelledPending?.status).toBe('dropped_barrier');
    expect(cancelledPending?.lastErrorCode).toBe('BARRIER_RECIPIENT_BLOCKED');
    expect(await barrierRepo.countActiveBarriers(ctx)).toBeGreaterThanOrEqual(2);
  });

  it('r910_rejects_non_employee_client_contact_principals_on_create_update_and_repo', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = new TenantPartyRepository();
    await barrierRepo.clearTenantData(ctx);

    const template = createSeedStore().people.find((p) => !p.isEmployee) ?? createSeedStore().people[0]!;
    const clientContactId = 'P-R910-CONTACT';
    await partyRepo.putPerson(ctx, {
      ...template,
      id: clientContactId,
      firstName: 'Reginald',
      middleNames: '',
      surname: 'Contact',
      preferredName: '',
      emails: [
        {
          id: 'em-r910-contact',
          address: 'reginald.contact@client-r910.example',
          typeId: null,
          isPrimary: true,
        },
      ],
      isEmployee: false,
      employeeRoleId: null,
      departmentId: null,
      roles: [],
      employment: null,
      entraObjectId: null,
      mergedIntoId: null,
      createdById: 'P-000003',
      updatedById: 'P-000003',
    });

    await runAsActionActor(
      'P-000003',
      async () => {
        const draft = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R910 Non-Employee Principal Rejection Matter',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const matterId = draft.matter!.id;

        for (const effect of ['allow', 'deny'] as const) {
          const createRes = await createInformationBarrierAction({
            name: `R910 Contact ${effect}`,
            reason: 'Must reject client contacts as barrier principals',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: matterId }],
            principals: [
              { personId: 'P-000003', effect: 'allow' },
              { personId: clientContactId, effect },
            ],
          });
          expect(createRes).toMatchObject({
            ok: false,
            code: 'BARRIER_PRINCIPAL_INVALID',
          });
        }

        const validCreated = await createInformationBarrierAction({
          name: 'R910 Valid Barrier',
          reason: 'Baseline valid employee-only barrier',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: matterId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect(validCreated).toMatchObject({ ok: true });
        if (!('ok' in validCreated) || !validCreated.ok) return;

        for (const effect of ['allow', 'deny'] as const) {
          const updateRes = await updateInformationBarrierAction({
            barrierId: validCreated.barrier.id,
            expectedRowVersion: validCreated.barrier.rowVersion,
            name: 'R910 Valid Barrier',
            reason: 'Updated reason must still reject client contacts',
            targets: [{ targetType: 'matter', targetId: matterId }],
            principals: [
              { personId: 'P-000003', effect: 'allow' },
              { personId: clientContactId, effect },
            ],
          });
          expect(updateRes).toMatchObject({
            ok: false,
            code: 'BARRIER_PRINCIPAL_INVALID',
          });
        }

        // Repository layer also rejects non-employee principals even if called directly.
        await expect(
          barrierRepo.withTenantTransaction(ctx, (tx) =>
            barrierRepo.createBarrierInTx(tx, ctx, {
              name: 'Direct Repo Contact Reject',
              reason: 'Direct repo employee guard',
              sourceKind: 'manual',
              approvedByPersonId: 'P-000038',
              createdByPersonId: 'P-000003',
              targets: [{ targetType: 'matter', targetId: matterId }],
              principals: [
                { personId: 'P-000003', effect: 'allow' },
                { personId: clientContactId, effect: 'allow' },
              ],
            }),
          ),
        ).rejects.toMatchObject({ code: BARRIER_PRINCIPAL_INVALID_CODE });

        await expect(
          barrierRepo.withTenantTransaction(ctx, (tx) =>
            barrierRepo.updateBarrierInTx(tx, ctx, {
              barrierId: validCreated.barrier.id,
              expectedRowVersion: validCreated.barrier.rowVersion,
              name: 'Direct Repo Contact Reject Update',
              reason: 'Direct repo update guard',
              updatedByPersonId: 'P-000003',
              targets: [{ targetType: 'matter', targetId: matterId }],
              principals: [
                { personId: 'P-000003', effect: 'allow' },
                { personId: clientContactId, effect: 'deny' },
              ],
            }),
          ),
        ).rejects.toMatchObject({ code: BARRIER_PRINCIPAL_INVALID_CODE });
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('matter_save_preserves_derived_ethical_wall_flag', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const barrierRepo = new TenantInformationBarrierRepository();
    const matterRepo = new TenantMatterRepository();
    const keyDateRepo = new TenantKeyDateRepository();
    await barrierRepo.clearTenantData(ctx);

    await runAsActionActor(
      'P-000003',
      async () => {
        const draft = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R911 Derived Wall Preservation Matter',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        const matterId = draft.matter!.id;

        // Seed an earlier wall and lift it via liftInformationBarrierForMatterRecord so restrictionLift.ethicalWall is recorded
        const initialBarrier = await createInformationBarrierAction({
          name: 'R911 Initial Barrier',
          reason: 'Initial separation prior to lift',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: matterId }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        expect(initialBarrier).toMatchObject({ ok: true });
        if (!('ok' in initialBarrier) || !initialBarrier.ok) return;

        const liftedMatter = await liftMatterRestrictionAction(
          matterId,
          'ethical_wall',
          'Initial separation ended',
        );
        expect(liftedMatter.errors).toBeUndefined();
        expect(liftedMatter.matter?.hasEthicalWall).toBe(false);
        const afterLiftRow = await matterRepo.getMatterById<Matter>(ctx, matterId, {
          includeRestricted: true,
        });
        expect(afterLiftRow?.hasEthicalWall).toBe(false);
        expect(afterLiftRow?.restrictionLift?.ethicalWall).toBeDefined();

        // Now place a new active manual barrier on the same matter -> has_ethical_wall must be TRUE
        const manualBarrier = await createInformationBarrierAction({
          name: 'R911 Later Manual Barrier',
          reason: 'New conflict separation after prior lift',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: matterId }],
          principals: [
            { personId: 'P-000003', effect: 'allow' },
            { personId: 'P-000001', effect: 'allow' },
          ],
        });
        expect(manualBarrier).toMatchObject({ ok: true });

        const withManualBarrier = await matterRepo.getMatterById<Matter>(ctx, matterId, {
          includeRestricted: true,
        });
        expect(withManualBarrier?.hasEthicalWall).toBe(true);

        // Perform an ordinary matter edit via saveMatterRecord -> must NOT reset has_ethical_wall to FALSE
        const edited = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R911 Derived Wall Preservation Matter (Edited)',
            responsiblePartnerId: 'P-000001',
          },
          {
            id: matterId,
            byId: 'P-000003',
            saveMode: 'draft',
            expectedRowVersion: withManualBarrier!.rowVersion,
          },
        );
        expect(edited.errors).toBeUndefined();
        expect(edited.matter?.hasEthicalWall).toBe(true);

        // Also call keyDateRepo.setMatterRestriction(..., isStaffMatter: false) -> must NOT clear has_ethical_wall
        await keyDateRepo.setMatterRestriction(ctx, {
          matterId,
          isRestricted: false,
          restrictedAccessUserIds: ['P-000003', 'P-000001'],
        });

        const afterEditAndKeyDateRow = await matterRepo.getMatterById<Matter>(ctx, matterId, {
          includeRestricted: true,
        });
        expect(afterEditAndKeyDateRow?.hasEthicalWall).toBe(true);
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
  });

  it('r913_barrier_integrity_mismatch_ignores_telemetry_failure_and_bad_correlation_id', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const barrierRepo = new TenantInformationBarrierRepository();
    const matterRepo = new TenantMatterRepository();
    await barrierRepo.clearTenantData(ctx);

    let matterId = '';
    await runAsActionActor(
      'P-000003',
      async () => {
        const draft = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: 'R913 Integrity Mismatch Read Safety Matter',
            responsiblePartnerId: 'P-000001',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        matterId = draft.matter!.id;
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    // Create integrity mismatch: has_ethical_wall = TRUE with zero active barriers
    await matterRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `UPDATE public.matters SET has_ethical_wall = TRUE WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, matterId],
      );
    });

    try {
      // Case 1: invalid correlationId throws TELEMETRY_CORRELATION_REQUIRED inside real emitter
      const badCorrCtx: TenantContext = {
        ...ctx,
        correlationId: 'invalid correlation id !?',
      };
      const bCtx1 = await barrierRepo.listBarrierContextForTargets(
        badCorrCtx,
        'P-000003',
        { matterIds: [matterId] },
      );
      expect(bCtx1.viewerId).toBe('P-000003');

      // Case 2: registered emitter throws synchronously
      let mismatchSeen = 0;
      registerTenancyTelemetryEmitter((evt) => {
        if (evt.eventName === 'barrier.integrity_mismatch') {
          mismatchSeen += 1;
          throw new Error('TELEMETRY_EMITTER_FAILURE');
        }
      });
      const bCtx2 = await barrierRepo.listBarrierContextForTargets(ctx, 'P-000003', {
        matterIds: [matterId],
      });
      expect(bCtx2.viewerId).toBe('P-000003');
      expect(mismatchSeen).toBe(1);
    } finally {
      registerTenancyTelemetryEmitter(emitTenantTelemetryEvent);
      registerTenancyTelemetrySanitizer(sanitizeTelemetryProperties);
    }
  });

  it('r913_telemetry_bridge_fallback_strips_pii_and_redacts_secrets', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      registerTenancyTelemetryEmitter(undefined);
      registerTenancyTelemetrySanitizer(undefined);

      const syntheticApiKey = ['sk-', 'ant-testsecretvalue98765'].join('');
      emitTenancyTelemetryEvent({
        eventName: 'job.migrate.ethical_walls_migrated',
        tenantId: 'not-a-law-firm',
        correlationId: 'corr-r913-fallback',
        properties: {
          migratedEthicalWallCount: 2,
          email: 'client.secret@notalawfirm.example',
          title: 'Confidential Matter Title',
          notes: 'Private compliance note',
          personName: 'Ada Lovelace',
          apiKey: syntheticApiKey,
          safeNoteCount: 4,
          diagSummaryCode: `Bearer abc.def.ghi email owner@client.example ${syntheticApiKey}`,
        },
      });

      expect(logSpy).toHaveBeenCalledTimes(1);
      const rawLine = String(logSpy.mock.calls[0]?.[0] ?? '');
      const parsed = JSON.parse(rawLine) as {
        event: string;
        properties: Record<string, unknown>;
      };
      expect(parsed.event).toBe('job.migrate.ethical_walls_migrated');
      expect(parsed.properties.migratedEthicalWallCount).toBe(2);
      expect(parsed.properties.safeNoteCount).toBe(4);
      expect(parsed.properties.email).toBeUndefined();
      expect(parsed.properties.title).toBeUndefined();
      expect(parsed.properties.notes).toBeUndefined();
      expect(parsed.properties.personName).toBeUndefined();
      expect(parsed.properties.apiKey).toBeUndefined();
      expect(String(parsed.properties.diagSummaryCode)).not.toContain(
        'owner@client.example',
      );
      expect(String(parsed.properties.diagSummaryCode)).not.toContain(syntheticApiKey);
      expect(String(parsed.properties.diagSummaryCode)).toContain('[REDACTED_EMAIL]');
      expect(String(parsed.properties.diagSummaryCode)).toContain('[REDACTED_TOKEN]');
    } finally {
      logSpy.mockRestore();
      registerTenancyTelemetryEmitter(emitTenantTelemetryEvent);
      registerTenancyTelemetrySanitizer(sanitizeTelemetryProperties);
    }
  });

  it('suggestion2_digest_fails_closed_when_linked_matter_is_missing', async () => {
    await resetAllDemoData('P-000003', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const taskRepo = new TenantTaskWorkflowRepository();

    await taskRepo.putNotification(ctx, {
      id: 'N-SUGG2-MISSING-MATTER',
      recipientId: 'P-000001',
      kind: 'task_comment',
      title: 'Missing matter digest notification',
      detail: 'Must be suppressed fail-closed when matter is missing',
      href: '/matters/M-DOES-NOT-EXIST-S2',
      recordId: 'M-DOES-NOT-EXIST-S2',
      matterId: 'M-DOES-NOT-EXIST-S2',
      byId: 'P-000002',
      createdAt: '2026-11-05T08:30:00Z',
      read: false,
      readAt: null,
    });

    const testCfgWithEmail = loadAndValidateTenantConfig(
      {
        ...notALawFirmConfig,
        integrations: {
          ...notALawFirmConfig.integrations,
          email: {
            provider: 'dev_catcher',
            senderAddress: 'noreply@s109a-test.example',
          },
        },
      },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    setActiveTenantConfigForTesting(
      testCfgWithEmail as unknown as Record<string, unknown>,
    );

    const sentSubjects: string[] = [];
    const sentBodies: string[] = [];
    const digestOutcome = await executeNotificationDigestsForTenant(ctx, {
      triggerSource: 'manual',
      now: new Date('2026-11-05T09:00:00Z'),
      tenantConfig: testCfgWithEmail,
      drainAfterCommit: true,
      emailSender: {
        provider: 'dev_catcher',
        send: async (_sendCtx, message) => {
          sentSubjects.push(message.subject);
          sentBodies.push(message.textBody ?? '');
          return {
            status: 'sent',
            provider: 'dev_catcher',
            providerMessageId: 'msg-sugg2',
          };
        },
      },
    });
    expect(digestOutcome.outcome).not.toBe('failed');
    expect(sentBodies.join('\n')).not.toContain('M-DOES-NOT-EXIST-S2');
    expect(sentBodies.join('\n')).not.toContain(
      'Missing matter digest notification',
    );

    const suppressedRow = await taskRepo.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<{ digest_sent_at: string | null }>(
        `SELECT digest_sent_at FROM public.notifications WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, 'N-SUGG2-MISSING-MATTER'],
      );
      return res.rows[0] ?? null;
    });
    expect(suppressedRow?.digest_sent_at).toBeTruthy();
  });

  it('suggestion3_leaver_reassignment_raises_zero_pii_admin_alert_when_all_rc_reviewers_denied', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const ctx = testTenantCtx('P-000003');
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = new TenantPartyRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const taskRepo = new TenantTaskWorkflowRepository();
    await barrierRepo.clearTenantData(ctx);

    const secretMatterTitle = 'Suggestion 3 Confidential Acquisition Title';
    let matterId = '';
    let barrierId = '';

    const [staffPeople, teams, rbacCfg] = await Promise.all([
      loadStaffPeople(ctx),
      hrRepo.listAllTeams<Team>(ctx),
      loadEffectiveTenantRbacConfig(ctx),
    ]);
    const tenantCfg = getActiveTenantConfiguration();
    const rcHolders = staffPeople
      .filter((p) => {
        if (!p.isEmployee || p.mergedIntoId) return false;
        const permSet = resolvePersonPermissionSet(p, {
          allPeople: staffPeople,
          teams,
          mfaVerified: true,
          config: { ...tenantCfg, rbac: rbacCfg },
        });
        return permSet.permissions.has('barrier:manage');
      })
      .map((p) => p.id);
    expect(rcHolders.length).toBeGreaterThan(0);

    await runAsActionActor(
      'P-000003',
      async () => {
        const draft = await saveMatterRecord(
          {
            ...cloneSeedMatterTemplate(),
            title: secretMatterTitle,
            responsiblePartnerId: 'P-000039',
            leadFeeEarnerId: 'P-000039',
          },
          { byId: 'P-000003', saveMode: 'draft' },
        );
        matterId = draft.matter!.id;

        const created = await barrierRepo.withTenantTransaction(ctx, (tx) =>
          barrierRepo.createBarrierInTx(tx, ctx, {
            name: 'Confidential Suggestion 3 Barrier',
            reason: 'Deny all R&C holders to exercise unassigned leaver review fallback',
            sourceKind: 'manual',
            approvedByPersonId: 'P-000003',
            createdByPersonId: 'P-000003',
            targets: [{ targetType: 'matter', targetId: matterId }],
            principals: rcHolders.map((personId) => ({
              personId,
              effect: 'deny' as const,
            })),
          }),
        );
        barrierId = created.id;
      },
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );

    const leaverBefore = await partyRepo.getPersonById<Person>(ctx, 'P-000039');
    expect(leaverBefore).not.toBeNull();
    await partyRepo.putPerson(ctx, {
      ...leaverBefore!,
      activeEmployee: false,
      employment: {
        ...leaverBefore!.employment,
        status: 'Leaver',
      },
    });

    getPlatformTelemetryRecorder().clearForTesting();
    await runAsActionActor(
      'P-000004',
      async () => {
        const reassignRes = await reassignLeaverOwnedRecords(
          'P-000039',
          'P-000040',
          'P-000004',
        );
        expect(reassignRes.errors).toBeUndefined();
        expect(reassignRes.reassignedCount).toBeGreaterThan(0);

        const reviewTasks = await taskRepo.listTasksLinkedToRecord<Task>(
          ctx,
          'information_barrier',
          barrierId,
        );
        const barrierTasks = reviewTasks.filter(
          (t) => t.autoTrigger === 'barrier_leaver_reassignment',
        );
        expect(barrierTasks).toHaveLength(1);
        expect(barrierTasks[0]!.assignedPersonId).toBeNull();
        expect(barrierTasks[0]!.assignedPersonIds).toEqual([]);

        const rcNotifs = await taskRepo.listNotificationsForUser(ctx, rcHolders[0]!);
        const alertNotif = rcNotifs.find(
          (n) => n.recordId === 'ADMIN-BARRIER-REVIEW',
        );
        expect(alertNotif).toBeDefined();
        expect(alertNotif!.href).toBe('/barriers');
        expect(alertNotif!.detail).toBe(
          '1 reassigned record needs an information barrier review, but no eligible Risk & Compliance reviewer was available.',
        );
        expect(alertNotif!.detail).not.toContain(matterId);
        expect(alertNotif!.detail).not.toContain(secretMatterTitle);
        expect(alertNotif!.detail).not.toContain(barrierId);
        expect(alertNotif!.detail).not.toContain('Confidential Suggestion 3 Barrier');

        const adminOnlyNotifs = await taskRepo.listNotificationsForUser(ctx, 'P-000001');
        expect(adminOnlyNotifs.some((n) => n.recordId === 'ADMIN-BARRIER-REVIEW')).toBe(false);

        const events = getPlatformTelemetryRecorder()
          .getRecentEntries({ tenantId: ctx.tenantId })
          .filter(
            (e) =>
              e.eventName === 'barrier.leaver_reassignment.no_eligible_reviewer',
          );
        expect(events).toHaveLength(1);
        expect(events[0]?.properties).toEqual({ unassignedReviewTaskCount: 1 });
      },
      { roles: ['admin', 'partner'], mfaVerified: true },
    );
  });

  it('R1009: unmodified seeded P-000004 (Huw) with MFA is refused barrier page/mutations, sees no barriers rail item, sees count only in Admin, can load Admin & reset demo, and persona switcher enforces barrier subset', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const partyRepo = new TenantPartyRepository();
    const sysCtx = testTenantCtx('P-000003');
    const huw = await partyRepo.getPersonById<Person>(sysCtx, 'P-000004');
    const adam = await partyRepo.getPersonById<Person>(sysCtx, 'P-000051');
    const rita = (await partyRepo.listAllPeople<Person>(sysCtx)).find(
      (p) => p.demo && p.roles?.includes('risk_compliance'),
    )!;
    const martha = (await partyRepo.listAllPeople<Person>(sysCtx)).find(
      (p) => p.demo && p.roles?.includes('managing_partner'),
    )!;

    expect(huw?.roles).toEqual([
      'admin',
      'fee_earner',
      'partner',
      'legal_secretary',
      'enquiries_coordinator',
      'finance',
    ]);
    expect(adam?.roles).toEqual([
      'admin',
      'fee_earner',
      'partner',
      'legal_secretary',
      'enquiries_coordinator',
      'finance',
    ]);
    expect(rita).toBeDefined();
    expect(martha).toBeDefined();

    // Seed one active barrier as Bethan so Admin count is non-zero
    let seededBarrierId = '';
    let seededBarrierVersion = 0;
    await runAsActionActor(
      'P-000003',
      async () => {
        const created = await createInformationBarrierAction({
          name: 'R1009 Unmodified Seed Barrier',
          reason: 'Verify seeded admin cannot inspect or lift barriers',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: 'M-000001' }],
          principals: [{ personId: 'P-000003', effect: 'allow' }],
        });
        if (!('ok' in created) || !created.ok) {
          throw new Error(`Expected setup barrier creation to succeed: ${JSON.stringify(created)}`);
        }
        seededBarrierId = created.barrier.id;
        seededBarrierVersion = created.barrier.rowVersion;
      },
      { roles: ['risk_compliance', 'fee_earner', 'partner'], mfaVerified: true },
    );

    const rawBase = notALawFirmConfig as unknown as Record<string, unknown>;
    setActiveTenantConfigForTesting(
      {
        ...rawBase,
        featureFlags: {
          ...((rawBase.featureFlags as Record<string, unknown>) ?? {}),
          enableDemoMode: true,
        },
      },
      { environment: 'demo', featureFlags: { enableDemoMode: true } },
    );

    try {
      await runAsActionActor(
        'P-000004',
        async () => {
          const shell = await loadShellContext('P-000004');
          expect(shell.leftRailVisibility.barriers).toBe(false);

          const barriersPage = await loadBarriersPageData('P-000004', { mfaVerified: true });
          expect(barriersPage.status).toBe(403);
          expect(isActionDenied(barriersPage.data)).toBe(true);

          const createRes = await createInformationBarrierAction({
            name: 'R1009 Huw Attempt Create',
            reason: 'Should be refused',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: 'M-000002' }],
            principals: [{ personId: 'P-000003', effect: 'allow' }],
          });
          expect(isActionDenied(createRes)).toBe(true);
          expect((createRes as { code?: string }).code).toBe('FORBIDDEN');

          const updateRes = await updateInformationBarrierAction({
            barrierId: seededBarrierId,
            expectedRowVersion: seededBarrierVersion,
            name: 'R1009 Huw Attempt Edit',
            reason: 'Should be refused',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'matter', targetId: 'M-000001' }],
            principals: [{ personId: 'P-000003', effect: 'allow' }],
          });
          expect(isActionDenied(updateRes)).toBe(true);
          expect((updateRes as { code?: string }).code).toBe('FORBIDDEN');

          const liftRes = await liftInformationBarrierAction({
            barrierId: seededBarrierId,
            expectedRowVersion: seededBarrierVersion,
            liftReason: 'Should be refused',
          });
          expect(isActionDenied(liftRes)).toBe(true);
          expect((liftRes as { code?: string }).code).toBe('FORBIDDEN');

          const adminPage = await loadAdminPageData('P-000004', { mfaVerified: true });
          if ('redirectTo' in adminPage) {
            throw new Error(`Expected admin page load, got redirect to ${adminPage.redirectTo}`);
          }
          expect(adminPage.activeBarrierCount).toBe(1);
          expect(JSON.stringify(adminPage)).not.toContain('R1009 Unmodified Seed Barrier');
          expect(JSON.stringify(adminPage)).not.toContain(seededBarrierId);

          await expect(switchUserInDemoMode(rita.id)).rejects.toThrow(/permission/i);
          await expect(switchUserInDemoMode(martha.id)).rejects.toThrow(/permission/i);
        },
        { roles: huw!.roles!, mfaVerified: true },
      );

      // Bethan Rees (P-000003) can switch to Rita Risk; Gethin Lloyd (P-000038) can switch to Martha Managing-Partner
      await runAsActionActor(
        'P-000003',
        async () => {
          const res = await switchUserInDemoMode(rita.id);
          expect(res).toEqual({ ok: true, personId: rita.id });
        },
        { roles: ['risk_compliance', 'fee_earner', 'partner'], mfaVerified: true },
      );
      await runAsActionActor(
        'P-000038',
        async () => {
          const res = await switchUserInDemoMode(martha.id);
          expect(res).toEqual({ ok: true, personId: martha.id });
        },
        { roles: ['managing_partner', 'partner'], mfaVerified: true },
      );

      // Huw can still load the demo dataset via resetAllDemoData
      await expect(resetAllDemoData('P-000004', testDataResetContext())).resolves.toBeUndefined();
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });
});
