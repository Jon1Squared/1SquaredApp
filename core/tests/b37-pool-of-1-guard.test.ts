import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantAuditRepository } from '../src/tenancy/auditRepository';
import { TenantRateOverrideRepository } from '../src/tenancy/rateOverrideRepository';
import {
  TenantDocumentRepository,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantKeyDateRepository,
  TenantMatterRepository,
  TenantPartyRepository,
  TenantPostgresPoolManager,
  TenantRegisterRepository,
  TenantTaskWorkflowRepository,
  buildDocumentBarrierVisibleSql,
  buildDocumentVisibleSql,
  buildEnquiryVisibleSqlPredicate,
  buildMatterHiddenFromViewerSql,
  buildQuoteVisibleSqlPredicate,
  buildRegisterEmployeeClientVisibleSqlPredicate,
  buildRegisterRecordVisibleSqlPredicate,
  buildTargetBarrierHiddenSql,
  buildTaskVisibleSqlPredicate,
  clearNestedConnectionAcquisitions,
  getGlobalTenantPostgresPoolManager,
  getNestedConnectionAcquisitions,
  setGlobalTenantPostgresPoolManagerForTesting,
  type TenantQuoteRecord,
  type TenantTaskLinkedRecord,
  type TenantTaskRecord,
} from '../src/index';
import { isActionDenied } from '@/domain/actionResult';
import type {
  ConflictCheckRecordInput,
  Enquiry,
  Matter,
  Person,
  Quote,
  Task,
} from '@/domain/types';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import {
  createOrProposeKeyDateRecord,
  createRegisterRecordService,
  prepareEnquiryConversion,
  reassignLeaverOwnedRecords,
  requestMatterBill,
  resetAllDemoData,
  saveEnquiryRecord,
  saveMatterRecord,
  savePersonRecord,
} from '@/server/services';
import {
  runAsTestActor,
  setTestActorSession,
  testTenantCtx,
} from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';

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
  holdClientMoney: 'No',
  matterFundingSource: 'The client',
  sourceOfFundsUnderstood: 'Yes',
  unusualPaymentRequests: 'No',
  regularTeamWork: 'Yes',
  capacityAndSupervision: 'Yes',
  imminentDeadlines: 'No',
  feeBasis: 'Fixed fee',
  moneyOnAccountRequested: 'Yes',
  valueOrExposure: 'Within normal range',
  limitationOfLiabilityProposed: 'No',
  reputationOrEthicalConcerns: 'No',
  sensitiveSectorOrMedia: 'No',
  specialCategoryDataOrConfidentiality: 'No',
};

function makeClearedConflictRecord(
  actorId: string,
  actorName: string,
): ConflictCheckRecordInput {
  return {
    status: 'Cleared',
    outcomeLabel: 'Cleared by fee earner',
    declarationConfirmed: true,
    reviewerMessage: '',
    lastRunAtDisplay: '01 Dec 2026',
    lastRunById: actorId,
    lastRunByName: actorName,
    submittedAtDisplay: '01 Dec 2026',
    submittedByName: actorName,
    parties: [],
    matches: [],
    runs: [],
    comments: [],
  };
}

async function runAsGuardActor<R>(
  actorId: string,
  fn: () => Promise<R>,
  options?: { mfaVerified?: boolean; roles?: readonly string[] },
): Promise<R> {
  setTestActorSession(actorId, options);
  try {
    return await runAsTestActor(actorId, fn, options);
  } finally {
    setTestActorSession(null);
  }
}

function sortedIds(items: readonly { id: string }[]): string[] {
  return Array.from(new Set(items.map((x) => x.id))).sort((a, b) =>
    a.localeCompare(b),
  );
}

describe('B37: Pool-of-1 connection starvation guard & CTE visibility parity', () => {
  let pool1: TenantPostgresPoolManager | null = null;
  let previousPoolManager: TenantPostgresPoolManager | undefined;
  let previousNestedDiagEnv: string | undefined;

  beforeAll(async () => {
    previousNestedDiagEnv = process.env.PLATFORM_DIAG_NESTED_TX;
    process.env.PLATFORM_DIAG_NESTED_TX = '1';

    await getGlobalTenantPostgresPoolManager().closeAllPools();
    pool1 = new TenantPostgresPoolManager({
      maxConnectionsPerTenant: 1,
      connectionTimeoutMillis: 2_000,
    });
    previousPoolManager = setGlobalTenantPostgresPoolManagerForTesting(pool1);

    clearNestedConnectionAcquisitions();
    await resetAllDemoData('P-000001', testDataResetContext());
    expect(getNestedConnectionAcquisitions()).toEqual([]);
  });

  afterAll(async () => {
    setTestActorSession(null);
    if (pool1) {
      await pool1.closeAllPools();
      pool1 = null;
    }
    setGlobalTenantPostgresPoolManagerForTesting(previousPoolManager ?? null);
    if (previousNestedDiagEnv === undefined) {
      delete process.env.PLATFORM_DIAG_NESTED_TX;
    } else {
      process.env.PLATFORM_DIAG_NESTED_TX = previousNestedDiagEnv;
    }
    await resetAllDemoData('P-000001', testDataResetContext());
  });

  it('fails fast on a pool of 1 when an autonomous transaction is opened inside an open transaction', async () => {
    const ctx = testDataResetContext();
    const matterRepo = new TenantMatterRepository();

    clearNestedConnectionAcquisitions();
    const startedMs = Date.now();
    let caughtError: unknown = null;
    try {
      await matterRepo.withTenantTransaction(ctx, async () => {
        await matterRepo.withAutonomousTenantTransaction(ctx, async (innerTx) => {
          await innerTx.query('SELECT 1 AS ok');
        });
      });
    } catch (err) {
      caughtError = err;
    }
    const elapsedMs = Date.now() - startedMs;

    expect(caughtError).not.toBeNull();
    expect(
      caughtError instanceof Error ? caughtError.message : String(caughtError),
    ).toMatch(/timeout|connect/i);
    expect(elapsedMs).toBeLessThan(8_000);

    const nested = getNestedConnectionAcquisitions();
    expect(nested.length).toBeGreaterThanOrEqual(1);
    expect(nested[0]).toMatchObject({
      tenantId: ctx.tenantId,
      reason: 'autonomous',
    });
  });

  it('executes all seven core service flows on a pool of 1 with zero nested connections', async () => {
    const ctx = testTenantCtx('P-000001', {
      roles: ['partner', 'admin', 'finance'],
      mfaVerified: true,
    });
    const matterRepo = new TenantMatterRepository();
    const partyRepo = new TenantPartyRepository();
    const taskRepo = new TenantTaskWorkflowRepository();
    const iqRepo = new TenantIntakeQuoteRepository();
    const kdRepo = new TenantKeyDateRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    // 1. Leaver reassignment
    const existingM11 = (await matterRepo.getMatterById<Matter>(ctx, 'M-000011', {
      includeRestricted: true,
    }))!;
    const p10Before = (await partyRepo.getPersonById<Person>(ctx, 'P-000010'))!;
    await runAsGuardActor(
      'P-000001',
      async () => {
        const prepMatter = await saveMatterRecord(
          {
            ...existingM11,
            leadFeeEarnerId: 'P-000010',
          },
          {
            id: 'M-000011',
            byId: 'P-000001',
            expectedRowVersion: existingM11.rowVersion,
          },
        );
        expect(prepMatter.matter).not.toBeNull();

        const prepLeaver = await savePersonRecord(
          {
            ...p10Before,
            employment: {
              ...p10Before.employment!,
              status: 'Leaver',
              effectiveTo: '2026-10-31',
            },
          },
          { id: 'P-000010', byId: 'P-000001' },
        );
        expect(prepLeaver.errors).toBeUndefined();
      },
      { roles: ['admin', 'partner'], mfaVerified: true },
    );

    clearNestedConnectionAcquisitions();
    const reassignRes = await runAsGuardActor(
      'P-000001',
      () => reassignLeaverOwnedRecords('P-000010', 'P-000004', 'P-000001'),
      { roles: ['admin', 'partner'], mfaVerified: true },
    );
    expect(reassignRes.errors).toBeUndefined();
    expect(reassignRes.reassignedCount).toBeGreaterThanOrEqual(1);
    expect(getNestedConnectionAcquisitions()).toEqual([]);

    // 2. Saving a matter with conflict check and work-type tasks
    clearNestedConnectionAcquisitions();
    const savedMatterRes = await runAsGuardActor(
      'P-000002',
      () =>
        saveMatterRecord(
          {
            title: 'B37 Pool-of-1 Matter With Work-Type Tasks',
            clientId: 'O-000001',
            practiceAreaId: 'work_type.corporate_and_commercial',
            workTypeSubcategoryId:
              'work_type.corporate_and_commercial_mergers_and_acquisitions',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
            conflictCheckRecord: makeClearedConflictRecord(
              'P-000002',
              'Dafydd Evans',
            ),
            riskAssessment: { answers: BASE_LOW_RISK_ANSWERS },
          },
          { byId: 'P-000002', saveMode: 'submit_cleared' },
        ),
      { roles: ['fee_earner'], mfaVerified: true },
    );
    expect(savedMatterRes.errors).toBeUndefined();
    expect(savedMatterRes.matter).not.toBeNull();
    expect(savedMatterRes.matter!.matterNumber).toMatch(/^PEN001-\d{4}$/);
    expect(savedMatterRes.matter!.matterStatusId).toBe('matter_status.active');
    const workTypeTasks = await taskRepo.listTasksLinkedToRecord<Task>(
      ctx,
      'matter',
      savedMatterRes.matter!.id,
    );
    expect(workTypeTasks.length).toBeGreaterThanOrEqual(1);
    expect(getNestedConnectionAcquisitions()).toEqual([]);

    // 5 (exercised alongside Flow 3 & explicitly standalone): raiseAutomaticTask via saveEnquiryRecord
    clearNestedConnectionAcquisitions();
    const autoEnqRes = await runAsGuardActor(
      'P-000001',
      () =>
        saveEnquiryRecord(
          {
            firstName: 'Bryn',
            lastName: 'GuardEnquiry',
            email: 'bryn.guardenquiry@example.invalid',
            phone: '029 2018 0101',
            preferredContactMethodId: 'contact_method.email',
            practiceAreaId: 'work_type.corporate_and_commercial',
            sourceId: 'record_source.website',
            summary: 'B37 Pool-of-1 Enquiry Contact Auto-Task Flow',
            notes: 'Triggers raiseAutomaticTask inside transaction',
            linkedOrganisationId: 'O-000001',
            assignedToId: 'P-000002',
            privacyNoticeGiven: true,
          },
          { byId: 'P-000001' },
        ),
      { roles: ['partner'], mfaVerified: true },
    );
    expect(autoEnqRes.errors).toBeUndefined();
    expect(autoEnqRes.enquiry).toBeDefined();
    const enqTasks = await taskRepo.listTasksLinkedToRecord<Task>(
      ctx,
      'enquiry',
      autoEnqRes.enquiry!.id,
    );
    expect(enqTasks.some((t) => t.autoTrigger === 'enquiry_contact')).toBe(true);
    expect(getNestedConnectionAcquisitions()).toEqual([]);

    // 3. Enquiry conversion (prepareEnquiryConversion + saveMatterRecord)
    clearNestedConnectionAcquisitions();
    const prepConv = await runAsGuardActor(
      'P-000001',
      () =>
        prepareEnquiryConversion(
          autoEnqRes.enquiry!.id,
          { useOrganisationId: 'O-000001' },
          'P-000001',
        ),
      { roles: ['partner'], mfaVerified: true },
    );
    expect(prepConv.ok).toBe(true);
    expect(prepConv.clientId).toBe('O-000001');

    const convSaveRes = await runAsGuardActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: 'B37 Pool-of-1 Converted Matter',
            clientId: prepConv.clientId!,
            sourceEnquiryId: autoEnqRes.enquiry!.id,
            practiceAreaId: 'work_type.corporate_and_commercial',
            workTypeSubcategoryId:
              'work_type.corporate_and_commercial_commercial_contracts',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
            conflictCheckRecord: makeClearedConflictRecord(
              'P-000001',
              'Rhian Morgan',
            ),
            riskAssessment: { answers: BASE_LOW_RISK_ANSWERS },
          },
          { byId: 'P-000001', saveMode: 'submit_cleared' },
        ),
      { roles: ['partner'], mfaVerified: true },
    );
    expect(convSaveRes.errors).toBeUndefined();
    expect(convSaveRes.matter).not.toBeNull();
    const convertedEnq = await iqRepo.getEnquiryById<Enquiry>(
      ctx,
      autoEnqRes.enquiry!.id,
      { includeRestricted: true },
    );
    expect(convertedEnq?.status).toBe('Converted');
    expect(convertedEnq?.convertedMatterId).toBe(convSaveRes.matter!.id);
    expect(getNestedConnectionAcquisitions()).toEqual([]);

    // 4. Key-date write
    const tomorrowIso = new Date(Date.now() + 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    clearNestedConnectionAcquisitions();
    const kdRes = await runAsGuardActor(
      'P-000001',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: 'M-000013',
            keyDateTypeId: 'court_deadline',
            title: 'B37 Pool-of-1 Key Date',
            dueDate: tomorrowIso,
            responsiblePersonIds: ['P-000001'],
          },
          'P-000001',
        ),
      { roles: ['partner', 'admin'], mfaVerified: true },
    );
    expect(kdRes, JSON.stringify(kdRes)).toMatchObject({ ok: true });
    const persistedKd = await kdRepo.getKeyDateById(
      ctx,
      kdRes.keyDate!.id,
      'P-000001',
      { hasRestrictedMatterAccess: true },
    );
    expect(persistedKd?.id).toBe(kdRes.keyDate!.id);
    expect(getNestedConnectionAcquisitions()).toEqual([]);

    // 6. Bill request
    clearNestedConnectionAcquisitions();
    const billRes = await runAsGuardActor(
      'P-000001',
      () => requestMatterBill('HAR001-0003', 'P-000001'),
      { roles: ['partner', 'finance'], mfaVerified: true },
    );
    expect(isActionDenied(billRes)).toBe(false);
    if (!isActionDenied(billRes)) {
      expect(billRes.ok).toBe(true);
      expect(billRes.taskId).toBeTruthy();
    }
    expect(getNestedConnectionAcquisitions()).toEqual([]);

    // 7. Information barrier create
    clearNestedConnectionAcquisitions();
    const barrierRes = await runAsGuardActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'B37 Pool-of-1 Guard Matter Barrier',
            reason: 'Verify single-connection execution on barrier create',
            approvedByPersonId: 'P-000038',
            targets: [
              { targetType: 'matter', targetId: savedMatterRes.matter!.id },
            ],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
          },
          'P-000003',
          { mfaVerified: true },
        ),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    expect(barrierRes.ok).toBe(true);
    if (barrierRes.ok) {
      const persistedBarrier = await barrierRepo.getBarrierById(
        ctx,
        barrierRes.barrier.id,
      );
      expect(persistedBarrier?.status).toBe('active');
    }
    expect(getNestedConnectionAcquisitions()).toEqual([]);
  });

  it('matches original SQL visibility predicates 100% across materialized CTE repositories', async () => {
    const ctx = testTenantCtx('P-000001', {
      roles: ['partner', 'risk_compliance', 'admin'],
      mfaVerified: true,
    });
    const matterRepo = new TenantMatterRepository();
    const partyRepo = new TenantPartyRepository();
    const iqRepo = new TenantIntakeQuoteRepository();
    const docRepo = new TenantDocumentRepository();
    const taskRepo = new TenantTaskWorkflowRepository();
    const kdRepo = new TenantKeyDateRepository();
    const regRepo = new TenantRegisterRepository();

    // Seed an HR staff matter, a client-barred person with linked matter/enquiry/quote/doc/task/register/notification/recently-viewed,
    // plus a personal Draft enquiry so every CTE layer has positive and negative matches.
    const nowIso = new Date().toISOString();
    const barredPersonId = await partyRepo.allocateNextPersonId(ctx);
    const seedExternalPerson = (await partyRepo.listAllPeople<Person>(ctx)).find(
      (p) =>
        !p.isEmployee &&
        !p.mergedIntoId &&
        !p.employment &&
        !p.entraObjectId &&
        !p.appRole &&
        !(p.roles && p.roles.length > 0),
    )!;
    await partyRepo.putPerson(ctx, {
      ...seedExternalPerson,
      id: barredPersonId,
      firstName: 'Carys',
      middleNames: '',
      surname: 'BarrierParity',
      preferredName: '',
      otherNames: [],
      isEmployee: false,
      employeeRoleId: null,
      appRole: null,
      roles: undefined,
      permissionOverrides: undefined,
      departmentId: null,
      employment: null,
      entraObjectId: null,
      emails: [],
      phones: [],
      addresses: [],
      createdFromEnquiryId: null,
      hasRestrictedAccessUserIds: false,
      restrictedAccessUserIds: [],
      mergedIntoId: null,
    });

    const matterId = await matterRepo.allocateNextMatterId(ctx);
    const seedMatter = (await matterRepo.getMatterById<Matter>(ctx, 'M-000001', {
      includeRestricted: true,
    }))!;
    await matterRepo.putMatter(ctx, {
      ...seedMatter,
      id: matterId,
      matterNumber: `B37PAR-${matterId}`,
      title: 'B37 Client Barrier Cascaded Matter',
      clientId: barredPersonId,
      additionalClientIds: [],
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000004',
      teamMemberIds: ['P-000001', 'P-000004'],
      isStaffMatter: false,
      hasEthicalWall: false,
      hasRestrictedAccessUserIds: false,
      restrictedAccessUserIds: [],
    });

    const staffMatterId = await matterRepo.allocateNextMatterId(ctx);
    await matterRepo.putMatter(ctx, {
      ...seedMatter,
      id: staffMatterId,
      matterNumber: `B37STF-${staffMatterId}`,
      title: 'B37 Pure HR Staff Matter',
      clientId: 'O-000001',
      additionalClientIds: [],
      responsiblePartnerId: 'P-000002',
      supervisingPartnerId: 'P-000002',
      leadFeeEarnerId: 'P-000002',
      teamMemberIds: ['P-000002'],
      isStaffMatter: true,
      hasEthicalWall: false,
      hasRestrictedAccessUserIds: false,
      restrictedAccessUserIds: [],
    });

    // Place a direct client barrier on barredPersonId: allow P-000001, deny P-000002, omit P-000004
    const barrierCreate = await runAsGuardActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'B37 Parity Client Barrier',
            reason: 'Verify materialized CTE parity vs inline SQL predicates',
            approvedByPersonId: 'P-000038',
            targets: [{ targetType: 'person', targetId: barredPersonId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'deny' },
            ],
          },
          'P-000003',
          { mfaVerified: true },
        ),
      { roles: ['risk_compliance', 'partner'], mfaVerified: true },
    );
    expect(barrierCreate, JSON.stringify(barrierCreate)).toMatchObject({ ok: true });

    const draftEnqId = await iqRepo.allocateNextEnquiryId(ctx);
    const seedEnq = (await iqRepo.listAllEnquiriesUnfiltered<Enquiry>(ctx))[0]!;
    await iqRepo.putEnquiry(ctx, {
      ...seedEnq,
      id: draftEnqId,
      reference: draftEnqId,
      status: 'Draft',
      firstName: 'Draft',
      lastName: 'ParityEnquiry',
      linkedPersonId: null,
      linkedOrganisationId: null,
      convertedMatterId: null,
      createdById: 'P-000001',
      takenById: 'P-000001',
      assignedToId: 'P-000001',
    });

    const barEnqId = await iqRepo.allocateNextEnquiryId(ctx);
    await iqRepo.putEnquiry(ctx, {
      ...seedEnq,
      id: barEnqId,
      reference: barEnqId,
      status: 'New',
      firstName: 'Barred',
      lastName: 'ParityEnquiry',
      linkedPersonId: barredPersonId,
      linkedOrganisationId: null,
      convertedMatterId: matterId,
      createdById: 'P-000001',
      takenById: 'P-000001',
      assignedToId: 'P-000001',
    });

    const barQuoteId = await iqRepo.allocateNextQuoteId(ctx);
    const seedQuote = (
      await iqRepo.listAllQuotesUnfiltered<TenantQuoteRecord>(ctx)
    )[0]!;
    await iqRepo.putQuote(ctx, {
      ...seedQuote,
      id: barQuoteId,
      reference: barQuoteId,
      status: 'Sent',
      linkedEnquiryId: barEnqId,
      linkedPersonId: barredPersonId,
      linkedOrganisationId: null,
      convertedMatterId: matterId,
    });

    const docId = 'DOC-B37-PARITY-001';
    await docRepo.putDocument(ctx, {
      id: docId,
      tenantId: ctx.tenantId,
      title: 'B37 Parity Document',
      fileName: 'b37-parity.docx',
      documentType: 'letter',
      outputFormat: 'docx',
      mimeType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSizeBytes: 128,
      fileSha256: 'b37paritysha',
      templateId: 'TPL-B37',
      templateName: 'B37 Template',
      templateVersionId: 'TPLV-B37',
      templateVersionNumber: 1,
      storageProvider: 'local-fs',
      storageKey: 'b37-parity-key',
      generatedByUserId: 'P-000001',
      generatedAt: nowIso,
      primaryMatterId: staffMatterId,
      primaryClientId: barredPersonId,
      isDeleted: false,
    });

    const kdId = await kdRepo.allocateNextKeyDateId(ctx);
    await kdRepo.putKeyDate(
      ctx,
      {
        id: kdId,
        matterId,
        keyDateTypeId: 'court_deadline',
        category: 'court_deadline',
        title: 'B37 Parity Key Date',
        dueDate: '2027-09-01',
        isCritical: false,
        source: 'manual',
        status: 'confirmed',
        teamId: seedMatter.owningTeamId ?? '',
        responsiblePersonIds: ['P-000001'],
        verification: {
          required: false,
          proposedById: 'P-000001',
          proposedAt: nowIso,
          verifiedById: 'P-000001',
          verifiedAt: nowIso,
        },
        createdById: 'P-000001',
        createdAt: nowIso,
        updatedById: 'P-000001',
        updatedAt: nowIso,
        version: 1,
      },
      { expectedVersion: null },
    );

    const taskBarId = await taskRepo.allocateNextTaskId(ctx);
    const seedTask = (
      await taskRepo.listAllTasksUnfiltered<TenantTaskRecord>(ctx)
    )[0]!;
    await taskRepo.putTask(ctx, {
      ...seedTask,
      id: taskBarId,
      reference: taskBarId,
      title: 'B37 Barrier Task via KeyDate and Doc',
      linkedKeyDateId: kdId,
      linkedRecords: [
        {
          recordType: 'key_date' as unknown as TenantTaskLinkedRecord['recordType'],
          recordId: kdId,
        },
        { recordType: 'matter', recordId: matterId },
        { recordType: 'enquiry', recordId: barEnqId },
        { recordType: 'quote', recordId: barQuoteId },
        { recordType: 'person', recordId: barredPersonId },
        {
          recordType: 'document' as unknown as TenantTaskLinkedRecord['recordType'],
          recordId: docId,
        },
      ],
      assignedPersonId: 'P-000001',
      assignedTeamId: null,
    });

    const regCreateRes = await runAsGuardActor(
      'P-000001',
      () =>
        createRegisterRecordService(
          {
            registerTypeKey: 'undertaking',
            title: 'B37 Parity Undertaking',
            matterId,
            fieldValues: {
              recipientName: 'Opposite Solicitors LLP',
              undertakingTerms: 'Parity test undertaking terms.',
              givenByPersonId: 'P-000001',
            },
          },
          'P-000001',
        ),
      { roles: ['partner', 'fee_earner'], mfaVerified: true },
    );
    expect(regCreateRes.ok, JSON.stringify(regCreateRes)).toBe(true);

    for (const userId of ['P-000001', 'P-000002', 'P-000004']) {
      const ntfId = await taskRepo.allocateNextNotificationId(ctx);
      await taskRepo.putNotification(ctx, {
        id: ntfId,
        recipientId: userId,
        kind: 'task_assigned',
        title: 'B37 Parity Notification',
        detail: 'Task assigned',
        href: `/tasks/${taskBarId}`,
        recordId: taskBarId,
        matterId,
        byId: 'P-000001',
        read: false,
        readAt: null,
        createdAt: nowIso,
      });
      await taskRepo.putRecentlyViewedForUser(ctx, userId, [
        matterId,
        staffMatterId,
        barEnqId,
        draftEnqId,
        barQuoteId,
        taskBarId,
        barredPersonId,
        docId,
      ]);
    }

    const viewerCases = [
      { viewerId: 'P-000001', hasRestrictedMatterAccess: false },
      { viewerId: 'P-000001', hasRestrictedMatterAccess: true },
      { viewerId: 'P-000002', hasRestrictedMatterAccess: true },
      { viewerId: 'P-000004', hasRestrictedMatterAccess: false },
      { viewerId: 'P-000004', hasRestrictedMatterAccess: true },
      { viewerId: '', hasRestrictedMatterAccess: false },
    ] as const;

    const queryRawIds = async (
      repo: TenantTaskWorkflowRepository,
      sql: string,
      params: readonly unknown[],
    ): Promise<string[]> =>
      repo.withTenantReadTransaction(ctx, async (tx) => {
        const res = await tx.query<{ id: string }>(sql, params);
        return sortedIds(res.rows);
      });

    // Verify all people cache warmed is irrelevant; clear nested counter
    clearNestedConnectionAcquisitions();
    for (const { viewerId, hasRestrictedMatterAccess } of viewerCases) {
      const [
        cteVisTasks,
        rawVisTasks,
        cteHiddenTasks,
        rawHiddenTasks,
        cteVisEnq,
        rawVisEnq,
        cteHidEnq,
        rawHidEnq,
        cteVisQuotes,
        rawVisQuotes,
        cteHidQuotes,
        rawHidQuotes,
        cteDocsWithStaff,
        rawDocsWithStaff,
        cteDocsBarrierOnly,
        rawDocsBarrierOnly,
        cteRegs,
        rawRegs,
      ] = await (async () => {
        // Sequential awaits on pool=1 (or each resolves cleanly on single connection)
        const a = sortedIds(
          await taskRepo.listVisibleTasks<Task>(ctx, viewerId, {
            hasRestrictedMatterAccess,
          }),
        );
        const b = await queryRawIds(
          taskRepo,
          `SELECT t.id FROM tasks t WHERE t.tenant_id = $1 AND ${buildTaskVisibleSqlPredicate(2, 3, 't')}`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
        );
        const c = (
          await taskRepo.listHiddenTaskIds(ctx, viewerId, {
            hasRestrictedMatterAccess,
          })
        )
          .slice()
          .sort((x, y) => x.localeCompare(y));
        const d = await queryRawIds(
          taskRepo,
          `SELECT t.id FROM tasks t WHERE t.tenant_id = $1 AND NOT ${buildTaskVisibleSqlPredicate(2, 3, 't')}`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
        );
        const e = sortedIds(
          await iqRepo.listVisibleEnquiries<Enquiry>(ctx, viewerId, {
            hasRestrictedMatterAccess,
          }),
        );
        const f = await queryRawIds(
          taskRepo,
          `SELECT e.id FROM enquiries e WHERE e.tenant_id = $1 AND ${buildEnquiryVisibleSqlPredicate(2, 3, 'e')}`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
        );
        const g = (
          await iqRepo.listHiddenEnquiryIds(ctx, viewerId, {
            hasRestrictedMatterAccess,
          })
        )
          .slice()
          .sort((x, y) => x.localeCompare(y));
        const h = await queryRawIds(
          taskRepo,
          `SELECT e.id FROM enquiries e WHERE e.tenant_id = $1 AND NOT ${buildEnquiryVisibleSqlPredicate(2, 3, 'e')}`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
        );
        const i = sortedIds(
          await iqRepo.listVisibleQuotes<Quote>(ctx, viewerId, {
            hasRestrictedMatterAccess,
          }),
        );
        const j = await queryRawIds(
          taskRepo,
          `SELECT q.id FROM quotes q WHERE q.tenant_id = $1 AND ${buildQuoteVisibleSqlPredicate(2, 3, 'q')}`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
        );
        const k = (
          await iqRepo.listHiddenQuoteIds(ctx, viewerId, {
            hasRestrictedMatterAccess,
          })
        )
          .slice()
          .sort((x, y) => x.localeCompare(y));
        const l = await queryRawIds(
          taskRepo,
          `SELECT q.id FROM quotes q WHERE q.tenant_id = $1 AND NOT ${buildQuoteVisibleSqlPredicate(2, 3, 'q')}`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
        );
        const m = sortedIds(
          await docRepo.listDocuments(ctx, {
            viewerId,
            hasRestrictedMatterAccess,
          }),
        );
        const n = await queryRawIds(
          taskRepo,
          `SELECT d.id FROM documents d WHERE d.tenant_id = $1 AND d.is_deleted = FALSE AND ${buildDocumentVisibleSql('d', 2, 3)}`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
        );
        const o = sortedIds(
          await docRepo.listDocuments(ctx, {
            viewerId,
          }),
        );
        const p = await queryRawIds(
          taskRepo,
          `SELECT d.id FROM documents d WHERE d.tenant_id = $1 AND d.is_deleted = FALSE AND ${buildDocumentBarrierVisibleSql('d', 2)}`,
          [ctx.tenantId, viewerId],
        );
        const r1 = sortedIds(
          await regRepo.listVisibleRegisterRecords(ctx, viewerId, {
            hasRestrictedMatterAccess,
          }),
        );
        const r2 = await queryRawIds(
          taskRepo,
          `SELECT r.id FROM register_records r
           WHERE r.tenant_id = $1
             AND ${buildRegisterRecordVisibleSqlPredicate(2, 3, 'r')}
             AND ${buildRegisterEmployeeClientVisibleSqlPredicate({
               viewerParamIndex: 2,
               canViewCddParamIndex: 4,
               canBypassEmployeeCddParamIndex: 5,
             })}`,
          [
            ctx.tenantId,
            viewerId,
            hasRestrictedMatterAccess,
            false,
            hasRestrictedMatterAccess,
          ],
        );
        return [
          a,
          b,
          c,
          d,
          e,
          f,
          g,
          h,
          i,
          j,
          k,
          l,
          m,
          n,
          o,
          p,
          r1,
          r2,
        ] as const;
      })();

      expect(cteVisTasks).toEqual(rawVisTasks);
      expect(cteHiddenTasks).toEqual(rawHiddenTasks);
      expect(cteVisEnq).toEqual(rawVisEnq);
      expect(cteHidEnq).toEqual(rawHidEnq);
      expect(cteVisQuotes).toEqual(rawVisQuotes);
      expect(cteHidQuotes).toEqual(rawHidQuotes);
      expect(cteDocsWithStaff).toEqual(rawDocsWithStaff);
      expect(cteDocsBarrierOnly).toEqual(rawDocsBarrierOnly);
      expect(cteRegs).toEqual(rawRegs);

      // Intake unified UNION ALL queue in all 3 modes (both, enquiries-only, quotes-only)
      const qBoth = await iqRepo.listVisibleIntakeQueuePageWithCount(ctx, viewerId, {
        includeEnquiries: true,
        includeQuotes: true,
        todayYmd: '2026-12-01',
        hasRestrictedMatterAccess,
        limit: 500,
      });
      expect(sortedIds(qBoth.enquiries as Enquiry[])).toEqual(rawVisEnq);
      expect(sortedIds(qBoth.quotes as Quote[])).toEqual(rawVisQuotes);

      const qEnqOnly = await iqRepo.listVisibleIntakeQueuePageWithCount(ctx, viewerId, {
        includeEnquiries: true,
        includeQuotes: false,
        todayYmd: '2026-12-01',
        hasRestrictedMatterAccess,
        limit: 500,
      });
      expect(sortedIds(qEnqOnly.enquiries as Enquiry[])).toEqual(rawVisEnq);
      expect(qEnqOnly.quotes).toEqual([]);

      const qQuoteOnly = await iqRepo.listVisibleIntakeQueuePageWithCount(
        ctx,
        viewerId,
        {
          includeEnquiries: false,
          includeQuotes: true,
          todayYmd: '2026-12-01',
          hasRestrictedMatterAccess,
          limit: 500,
        },
      );
      expect(qQuoteOnly.enquiries).toEqual([]);
      expect(sortedIds(qQuoteOnly.quotes as Quote[])).toEqual(rawVisQuotes);

      if (viewerId) {
        const cteNotifs = sortedIds(
          await taskRepo.listNotificationsForUser(ctx, viewerId, {
            viewerId,
            hasRestrictedMatterAccess,
          }),
        );
        const rawNotifs = await queryRawIds(
          taskRepo,
          `SELECT n.id FROM notifications n
           WHERE n.tenant_id = $1
             AND n.user_id = $3
             AND NOT EXISTS (
               SELECT 1 FROM matters m_nf
                WHERE m_nf.tenant_id = n.tenant_id
                  AND (m_nf.id = n.record_id OR m_nf.id = n.matter_id)
                  AND ${buildMatterHiddenFromViewerSql('m_nf', 2, 4)}
             )
             AND NOT EXISTS (
               SELECT 1 FROM key_dates kd_nf
               LEFT JOIN matters km_nf ON km_nf.tenant_id = kd_nf.tenant_id AND km_nf.id = kd_nf.matter_id
               LEFT JOIN enquiries ke_nf ON ke_nf.tenant_id = kd_nf.tenant_id AND ke_nf.id = kd_nf.enquiry_id
                WHERE kd_nf.tenant_id = n.tenant_id AND kd_nf.id = n.record_id
                  AND (
                    (kd_nf.matter_id IS NOT NULL AND km_nf.id IS NOT NULL AND ${buildMatterHiddenFromViewerSql('km_nf', 2, 4)})
                    OR (ke_nf.id IS NOT NULL AND NOT ${buildEnquiryVisibleSqlPredicate(2, 4, 'ke_nf')})
                  )
             )
             AND NOT EXISTS (
               SELECT 1 FROM enquiries e_nf WHERE e_nf.tenant_id = n.tenant_id AND e_nf.id = n.record_id AND NOT ${buildEnquiryVisibleSqlPredicate(2, 4, 'e_nf')}
             )
             AND NOT EXISTS (
               SELECT 1 FROM quotes q_nf WHERE q_nf.tenant_id = n.tenant_id AND q_nf.id = n.record_id AND NOT ${buildQuoteVisibleSqlPredicate(2, 4, 'q_nf')}
             )
             AND NOT EXISTS (
               SELECT 1 FROM tasks t_nf WHERE t_nf.tenant_id = n.tenant_id AND t_nf.id = n.record_id AND NOT ${buildTaskVisibleSqlPredicate(2, 4, 't_nf')}
             )
             AND NOT EXISTS (
               SELECT 1 FROM register_records r_nf WHERE r_nf.tenant_id = n.tenant_id AND r_nf.id = n.record_id AND NOT ${buildRegisterRecordVisibleSqlPredicate(2, 4, 'r_nf')}
             )
             AND NOT EXISTS (
               SELECT 1 FROM documents d_nf WHERE d_nf.tenant_id = n.tenant_id AND d_nf.id = n.record_id AND NOT ${buildDocumentVisibleSql('d_nf', 2, 4)}
             )
             AND NOT ${buildTargetBarrierHiddenSql('person', 'n.record_id', 2, 'n.tenant_id')}
             AND NOT ${buildTargetBarrierHiddenSql('organisation', 'n.record_id', 2, 'n.tenant_id')}
             AND NOT ${buildTargetBarrierHiddenSql('document', 'n.record_id', 2, 'n.tenant_id')}`,
          [ctx.tenantId, viewerId, viewerId, hasRestrictedMatterAccess],
        );
        expect(cteNotifs).toEqual(rawNotifs);

        const cteRecent = await taskRepo.getRecentlyViewedForUser(ctx, viewerId, {
          viewerId,
          hasRestrictedMatterAccess,
        });
        expect(cteRecent.includes(barredPersonId)).toBe(viewerId === 'P-000001');
        expect(cteRecent.includes(matterId)).toBe(viewerId === 'P-000001');
        expect(cteRecent.includes(staffMatterId)).toBe(
          viewerId === 'P-000002' || hasRestrictedMatterAccess,
        );
        expect(cteRecent.includes(draftEnqId)).toBe(viewerId === 'P-000001');
        expect(cteRecent.includes(docId)).toBe(
          viewerId === 'P-000001' && hasRestrictedMatterAccess,
        );
      }
    }

    expect(getNestedConnectionAcquisitions()).toEqual([]);
  });

  it('R967: shares explicitPoolManager with TenantAuditRepository across party merge and rate-override transactions on a pool of 1 with atomic rollback', async () => {
    const ctx = testDataResetContext();
    const explicitPool1 = new TenantPostgresPoolManager({
      maxConnectionsPerTenant: 1,
      connectionTimeoutMillis: 2_000,
    });
    const partyRepo = new TenantPartyRepository({ poolManager: explicitPool1 });
    const rateRepo = new TenantRateOverrideRepository({ poolManager: explicitPool1 });
    const auditRepo = new TenantAuditRepository({ poolManager: explicitPool1 });

    try {
      const allOrgs = await partyRepo.listAllOrganisations<{ id: string }>(ctx);
      expect(allOrgs.length).toBeGreaterThanOrEqual(2);
      const survivorOrgId = allOrgs[0]!.id;
      const mergedOrgId = allOrgs[1]!.id;

      // 1a. Outer transaction throwing after executeMergeInTransaction must roll back BOTH merge and audit rows (zero nested acquisitions)
      clearNestedConnectionAcquisitions();
      const rollbackMarker = `R967-MERGE-RB-${Date.now()}`;
      await expect(
        partyRepo.withTenantTransaction(ctx, async () => {
          await partyRepo.executeMergeInTransaction(ctx, {
            recordType: 'organisation',
            survivorId: survivorOrgId,
            mergedId: mergedOrgId,
            auditEntries: [
              {
                recordType: 'organisation',
                recordId: survivorOrgId,
                action: 'merge',
                field: 'Merged duplicate',
                oldValue: mergedOrgId,
                newValue: rollbackMarker,
                byId: 'P-000001',
                at: '2026-12-07T12:00:00.000Z',
              },
            ],
          });
          throw new Error('FORCED_MERGE_OUTER_ROLLBACK');
        }),
      ).rejects.toThrow(/FORCED_MERGE_OUTER_ROLLBACK/);
      expect(getNestedConnectionAcquisitions()).toEqual([]);

      const auditsAfterMergeRb = await auditRepo.listAuditEntriesForRecord(
        ctx,
        'organisation',
        survivorOrgId,
      );
      expect(auditsAfterMergeRb.some((a) => a.newValue === rollbackMarker)).toBe(false);

      // 1b. Normal merge commits cleanly with zero nested connection acquisitions
      const commitMarker = `R967-MERGE-OK-${Date.now()}`;
      await partyRepo.executeMergeInTransaction(ctx, {
        recordType: 'organisation',
        survivorId: survivorOrgId,
        mergedId: mergedOrgId,
        auditEntries: [
          {
            recordType: 'organisation',
            recordId: survivorOrgId,
            action: 'merge',
            field: 'Merged duplicate',
            oldValue: mergedOrgId,
            newValue: commitMarker,
            byId: 'P-000001',
            at: '2026-12-07T12:01:00.000Z',
          },
        ],
      });
      expect(getNestedConnectionAcquisitions()).toEqual([]);
      const auditsAfterMergeCommit = await auditRepo.listAuditEntriesForRecord(
        ctx,
        'organisation',
        survivorOrgId,
      );
      expect(auditsAfterMergeCommit.some((a) => a.newValue === commitMarker)).toBe(true);

      // 2a. Rate-override upsert inside an outer failing transaction rolls back BOTH override and audit with zero nested acquisitions
      clearNestedConnectionAcquisitions();
      const rateRollbackMarker = `R967-RATE-RB-${Date.now()}`;
      await expect(
        rateRepo.withTenantTransaction(ctx, async () => {
          await rateRepo.upsertClientRateOverride(
            ctx,
            {
              clientType: 'organisation',
              clientId: survivorOrgId,
              gradeKey: 'partner',
              rateMinorUnits: 45_000,
              effectiveFrom: '2099-01-01',
              effectiveTo: '2099-12-31',
              byId: 'P-000001',
              notes: rateRollbackMarker,
            },
            [
              {
                recordType: 'organisation',
                recordId: survivorOrgId,
                action: 'update',
                field: 'Client rate override',
                oldValue: null,
                newValue: rateRollbackMarker,
                byId: 'P-000001',
                at: '2026-12-07T12:02:00.000Z',
              },
            ],
          );
          throw new Error('FORCED_RATE_OUTER_ROLLBACK');
        }),
      ).rejects.toThrow(/FORCED_RATE_OUTER_ROLLBACK/);
      expect(getNestedConnectionAcquisitions()).toEqual([]);

      const overridesAfterRb = await rateRepo.listClientRateOverrides(ctx, {
        clientId: survivorOrgId,
      });
      expect(overridesAfterRb.some((o) => o.notes === rateRollbackMarker)).toBe(false);
      const auditsAfterRateRb = await auditRepo.listAuditEntriesForRecord(
        ctx,
        'organisation',
        survivorOrgId,
      );
      expect(auditsAfterRateRb.some((a) => a.newValue === rateRollbackMarker)).toBe(false);

      // 2b. Normal rate-override upsert commits both override and audit with zero nested acquisitions
      const rateCommitMarker = `R967-RATE-OK-${Date.now()}`;
      const savedOverride = await rateRepo.upsertClientRateOverride(
        ctx,
        {
          clientType: 'organisation',
          clientId: survivorOrgId,
          gradeKey: 'partner',
          rateMinorUnits: 47_500,
          effectiveFrom: '2099-01-01',
          effectiveTo: '2099-12-31',
          byId: 'P-000001',
          notes: rateCommitMarker,
        },
        [
          {
            recordType: 'organisation',
            recordId: survivorOrgId,
            action: 'update',
            field: 'Client rate override',
            oldValue: null,
            newValue: rateCommitMarker,
            byId: 'P-000001',
            at: '2026-12-07T12:03:00.000Z',
          },
        ],
      );
      expect(getNestedConnectionAcquisitions()).toEqual([]);
      expect(savedOverride.notes).toBe(rateCommitMarker);
      const auditsAfterRateCommit = await auditRepo.listAuditEntriesForRecord(
        ctx,
        'organisation',
        survivorOrgId,
      );
      expect(auditsAfterRateCommit.some((a) => a.newValue === rateCommitMarker)).toBe(true);
    } finally {
      await explicitPool1.closeAllPools();
    }
  });
});
