import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantPostgresPoolManager,
  TenantRegisterRepository,
  loadAndValidateTenantConfig,
  resolveTenantFromVerifiedToken,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import notALawFirmBaseConfig from '../../client-not-a-law-firm/config/base.json';
import { isActionDenied } from '@/domain/actionResult';
import type { ConflictCheckRecordInput, Matter } from '@/domain/types';
import { setActiveTenantConfigForTesting } from '@/platform/tenantRuntime';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import {
  createOrProposeKeyDateRecord,
  getMatterOpeningGateStateRecord,
  openProspectiveMatterRecord,
  overrideMatterOpeningPreconditionRecord,
  recordKeyDateNotApplicableRecord,
  resetAllDemoData,
  saveMatterRecord,
  signOffMatterCostsRecord,
  transitionRegisterRecordService,
  updateMatterConflictRecord,
} from '@/server/services';
import {
  auditEntriesSince,
  getKeyDateRepository,
  getMatterRepository,
  markAuditPosition,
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

const HIGH_RISK_ANSWERS: Record<string, string> = {
  ...BASE_LOW_RISK_ANSWERS,
  highRiskJurisdictionLink: 'Yes',
};

const HIGH_RISK_FOLLOW_UPS: Record<string, string> = {
  highRiskJurisdictionLink: 'Simulated high-risk jurisdiction factor for B39 R955 test.',
};

function makeConflictRecord(
  actorId: string,
  actorName: string,
  status: ConflictCheckRecordInput['status'] = 'Cleared',
): ConflictCheckRecordInput {
  return {
    status,
    outcomeLabel:
      status === 'Referred'
        ? 'Referred to risk for review'
        : status === 'In progress'
          ? 'Pending'
          : 'Cleared by fee earner',
    declarationConfirmed: status !== 'In progress',
    reviewerMessage: status === 'Referred' ? 'Requires Risk review.' : '',
    lastRunAtDisplay: '02 Dec 2026',
    lastRunById: actorId,
    lastRunByName: actorName,
    submittedAtDisplay: status === 'In progress' ? null : '02 Dec 2026',
    submittedByName: status === 'In progress' ? null : actorName,
    parties: [],
    matches: [],
    comments: [],
    runs: [],
  };
}

describe('B39: Required key dates on draft and prospective matters', () => {
  afterEach(async () => {
    setTestActorSession(null);
    setActiveTenantConfigForTesting(null);
    await resetAllDemoData('P-000001', testDataResetContext());
  });

  it('1. Submitting a new Dispute Resolution matter with no limitation key date lands in Prospective and reports Limitation date missing on opening gate', async () => {
    const store = loadCommittedSeedStore();
    const prospectiveStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'prospective',
    )!.id;

    const res = await runAsTestActor(
      'P-000002',
      () =>
        saveMatterRecord(
          {
            title: 'B39 Prospective DR Matter Without Limitation',
            clientId: 'O-000001',
            practiceAreaId: 'work_type.dispute_resolution',
            workTypeSubcategoryId:
              'work_type.dispute_resolution_pre_action_correspondence',
            matterTypeId: 'matter_type.litigation',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
            parties: [],
            conflictCheckRecord: makeConflictRecord('P-000002', 'Dafydd Evans'),
            riskAssessment: { answers: {} },
          },
          { byId: 'P-000002', saveMode: 'submit_cleared' },
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );

    expect(res.errors).toBeUndefined();
    expect(res.matter).not.toBeNull();
    expect(res.matter!.matterStatusId).toBe(prospectiveStatusId);
    expect(res.matter!.openedAt).toBeNull();
    expect(res.matter!.matterNumber).not.toBe('DRAFT');
    expect(res.matter!.matterNumber.startsWith('DRAFT')).toBe(false);

    const gateRes = await runAsTestActor(
      'P-000002',
      () => getMatterOpeningGateStateRecord(res.matter!.id, 'P-000002'),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(!isActionDenied(gateRes) && gateRes.ok).toBe(true);
    if (!isActionDenied(gateRes) && gateRes.ok) {
      expect(gateRes.isProspective).toBe(true);
      expect(gateRes.missingRequiredKeyDateTypes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'limitation', label: 'Limitation date' }),
        ]),
      );
    }
  });

  it('2. openProspectiveMatterRecord refuses without Limitation date and opens after adding the key date or recording Not applicable', async () => {
    const store = loadCommittedSeedStore();
    const activeStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'active',
    )!.id;
    const prospectiveStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'prospective',
    )!.id;

    const createProspectiveDr = async (title: string): Promise<Matter> => {
      const saveRes = await runAsTestActor(
        'P-000002',
        () =>
          saveMatterRecord(
            {
              title,
              clientId: 'O-000001',
              practiceAreaId: 'work_type.dispute_resolution',
              workTypeSubcategoryId:
                'work_type.dispute_resolution_pre_action_correspondence',
              matterTypeId: 'matter_type.litigation',
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000002',
              teamMemberIds: ['P-000001', 'P-000002'],
              parties: [],
              conflictCheckRecord: makeConflictRecord('P-000002', 'Dafydd Evans'),
              riskAssessment: { answers: {} },
            },
            { byId: 'P-000002', saveMode: 'submit_cleared' },
          ),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(saveRes.errors).toBeUndefined();
      const matter = saveRes.matter!;

      for (const key of ['engagement_signed', 'funds_on_account'] as const) {
        const ovrRes = await runAsTestActor(
          'P-000001',
          () =>
            overrideMatterOpeningPreconditionRecord(
              {
                matterId: matter.id,
                preconditionKey: key,
                reason: 'Urgent partner override for Dispute Resolution B39 test.',
              },
              'P-000001',
            ),
          { roles: ['partner'], mfaVerified: true },
        );
        expect(!isActionDenied(ovrRes) && ovrRes.ok).toBe(true);
      }
      return matter;
    };

    // Branch A: adding a limitation key date unlocks opening
    const matterA = await createProspectiveDr('B39 Open Via Key Date Matter');
    const blockedA = await runAsTestActor(
      'P-000001',
      () => openProspectiveMatterRecord(matterA.id, 'P-000001'),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(isActionDenied(blockedA)).toBe(false);
    expect(blockedA).toMatchObject({
      ok: false,
      code: 'MATTER_OPENING_GATE_BLOCKED',
    });
    if (!isActionDenied(blockedA) && !blockedA.ok) {
      expect(blockedA.errors?.keyDates).toMatch(/Limitation date/i);
    }
    const stillProspective = await getMatterRepository().getMatterById<Matter>(
      testTenantCtx('P-000001'),
      matterA.id,
    );
    expect(stillProspective?.matterStatusId).toBe(prospectiveStatusId);

    const addKdRes = await runAsTestActor(
      'P-000002',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: matterA.id,
            keyDateTypeId: 'limitation',
            title: 'Limitation date',
            dueDate: '2028-06-15',
            source: 'manual',
            responsiblePersonIds: ['P-000002'],
          },
          'P-000002',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(addKdRes.ok).toBe(true);

    const openARes = await runAsTestActor(
      'P-000001',
      () => openProspectiveMatterRecord(matterA.id, 'P-000001'),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(!isActionDenied(openARes) && openARes.ok).toBe(true);
    if (!isActionDenied(openARes) && openARes.ok) {
      expect(openARes.matter.matterStatusId).toBe(activeStatusId);
      expect(openARes.matter.openedAt).toBeTruthy();
    }

    // Branch B: marking limitation Not applicable with a reason unlocks opening
    const matterB = await createProspectiveDr('B39 Open Via N/A Matter');
    const blockedB = await runAsTestActor(
      'P-000001',
      () => openProspectiveMatterRecord(matterB.id, 'P-000001'),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(!isActionDenied(blockedB) && !blockedB.ok).toBe(true);

    const naRes = await runAsTestActor(
      'P-000001',
      () =>
        recordKeyDateNotApplicableRecord(
          {
            matterId: matterB.id,
            keyDateTypeId: 'limitation',
            reason: 'Declaratory claim only; no statutory limitation date applies.',
          },
          'P-000001',
        ),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(naRes.ok).toBe(true);

    const openBRes = await runAsTestActor(
      'P-000001',
      () => openProspectiveMatterRecord(matterB.id, 'P-000001'),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(!isActionDenied(openBRes) && openBRes.ok).toBe(true);
    if (!isActionDenied(openBRes) && openBRes.ok) {
      expect(openBRes.matter.matterStatusId).toBe(activeStatusId);
      expect(openBRes.matter.openedAt).toBeTruthy();
    }
  });

  it('3. Direct submit that would immediately become Active refuses without required key dates and writes nothing to PostgreSQL', async () => {
    const uniqueTitle = `B39 Immediate Active Refusal ${Date.now()}`;
    const res = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: uniqueTitle,
            clientId: 'O-000001',
            practiceAreaId: 'work_type.dispute_resolution',
            workTypeSubcategoryId:
              'work_type.real_estate_and_property_landlord_and_tenant',
            matterTypeId: 'matter_type.litigation',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000001',
            teamMemberIds: ['P-000001'],
            parties: [],
            conflictCheckRecord: makeConflictRecord('P-000001', 'Rhian Morgan'),
            riskAssessment: { answers: {} },
          },
          { byId: 'P-000001', saveMode: 'submit_cleared' },
        ),
      { roles: ['partner'], mfaVerified: false },
    );

    expect(res.matter).toBeNull();
    expect(res.errors?.keyDates).toMatch(
      /This matter can't open until its required key dates are added or marked not applicable.*Limitation date/i,
    );

    const existing = await getMatterRepository().listVisibleMatters<Matter>(
      testTenantCtx('P-000001'),
      { viewerId: 'P-000001', hasRestrictedMatterAccess: true },
    );
    expect(existing.some((m) => m.title === uniqueTitle)).toBe(false);
  });

  it('4. Conflict-review referral saves Prospective cleanly and approval refuses Active transition while Limitation date is missing', async () => {
    const store = loadCommittedSeedStore();
    const prospectiveStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'prospective',
    )!.id;
    const activeStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'active',
    )!.id;

    const referRes = await runAsTestActor(
      'P-000002',
      () =>
        saveMatterRecord(
          {
            title: 'B39 Conflict Referral Missing Limitation Date',
            clientId: 'O-000001',
            practiceAreaId: 'work_type.dispute_resolution',
            workTypeSubcategoryId:
              'work_type.real_estate_and_property_landlord_and_tenant',
            matterTypeId: 'matter_type.litigation',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
            parties: [],
            conflictCheckRecord: makeConflictRecord(
              'P-000002',
              'Dafydd Evans',
              'Referred',
            ),
            riskAssessment: { answers: {} },
          },
          { byId: 'P-000002', saveMode: 'submit_referred' },
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );

    expect(referRes.errors).toBeUndefined();
    expect(referRes.matter).not.toBeNull();
    expect(referRes.matter!.matterStatusId).toBe(prospectiveStatusId);
    expect(referRes.matter!.matterNumber.startsWith('DRAFT')).toBe(false);

    const approveRes = await runAsTestActor(
      'P-000003',
      () =>
        updateMatterConflictRecord(
          referRes.matter!.id,
          {
            ...referRes.matter!.conflictCheckRecord!,
            status: 'Approved',
            outcomeLabel: 'Approved by Risk & Compliance',
          },
          'P-000003',
        ),
      { roles: ['risk_compliance'], mfaVerified: false },
    );

    expect(approveRes.errors).toBeUndefined();
    expect(approveRes.matter).not.toBeNull();
    expect(approveRes.matter!.matterStatusId).toBe(prospectiveStatusId);
    expect(approveRes.matter!.openedAt).toBeNull();
    expect(
      approveRes.warnings?.some((w) => /required key date.*Limitation date/i.test(w)),
    ).toBe(true);

    const addKd = await runAsTestActor(
      'P-000002',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: referRes.matter!.id,
            keyDateTypeId: 'limitation',
            dueDate: '2028-09-01',
            source: 'manual',
            responsiblePersonIds: ['P-000002'],
          },
          'P-000002',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(addKd.ok).toBe(true);

    const openRes = await runAsTestActor(
      'P-000001',
      () => openProspectiveMatterRecord(referRes.matter!.id, 'P-000001'),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(!isActionDenied(openRes) && openRes.ok).toBe(true);
    if (!isActionDenied(openRes) && openRes.ok) {
      expect(openRes.matter.matterStatusId).toBe(activeStatusId);
    }
  });

  it('5. Draft key date and Not-applicable writes enforce keydate:edit permission, barrier/staff-matter visibility, and write PostgreSQL audit logs', async () => {
    const barrierDraftRes = await runAsTestActor(
      'P-000002',
      () =>
        saveMatterRecord(
          {
            title: 'B39 Draft Barrier Permission & Audit Test',
            clientId: 'O-000001',
            practiceAreaId: 'work_type.dispute_resolution',
            workTypeSubcategoryId:
              'work_type.dispute_resolution_pre_action_correspondence',
            matterTypeId: 'matter_type.litigation',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
            parties: [],
            conflictCheckRecord: makeConflictRecord(
              'P-000002',
              'Dafydd Evans',
              'In progress',
            ),
            riskAssessment: { answers: {} },
          },
          { byId: 'P-000002', saveMode: 'draft' },
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(barrierDraftRes.errors).toBeUndefined();
    const barrierDraftId = barrierDraftRes.matter!.id;

    // 5a. Enquiries coordinator actor (P-000042, lacks keydate:edit) is refused on both actions
    const noEditKd = await runAsTestActor(
      'P-000042',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: barrierDraftId,
            keyDateTypeId: 'limitation',
            dueDate: '2028-05-01',
            source: 'manual',
            responsiblePersonIds: ['P-000002'],
          },
          'P-000042',
        ),
      { roles: ['enquiries_coordinator'], mfaVerified: false },
    );
    expect(noEditKd.ok).toBe(false);
    expect(noEditKd.error).toMatch(/keydate:edit/i);

    const noEditNa = await runAsTestActor(
      'P-000042',
      () =>
        recordKeyDateNotApplicableRecord(
          {
            matterId: barrierDraftId,
            keyDateTypeId: 'limitation',
            reason: 'Attempt without keydate:edit permission',
          },
          'P-000042',
        ),
      { roles: ['enquiries_coordinator'], mfaVerified: false },
    );
    expect(noEditNa.ok).toBe(false);
    expect(noEditNa.error).toMatch(/keydate:edit/i);

    // 5b. Active information barrier excluding fee earner P-000006
    const barrierCreate = await runAsTestActor(
      'P-000003',
      () =>
        createInformationBarrierRecord(
          {
            name: 'B39 Draft Barrier',
            reason: 'Restrict draft key dates to P-000002 and P-000001',
            approvedByPersonId: 'P-000003',
            targets: [{ targetType: 'matter', targetId: barrierDraftId }],
            principals: [
              { personId: 'P-000001', effect: 'allow' },
              { personId: 'P-000002', effect: 'allow' },
            ],
          },
          'P-000003',
        ),
      { roles: ['risk_compliance'], mfaVerified: true },
    );
    expect(!isActionDenied(barrierCreate) && barrierCreate.ok).toBe(true);

    const barredKd = await runAsTestActor(
      'P-000006',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: barrierDraftId,
            keyDateTypeId: 'limitation',
            dueDate: '2028-05-01',
            source: 'manual',
            responsiblePersonIds: ['P-000006'],
          },
          'P-000006',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(barredKd.ok).toBe(false);
    expect(barredKd.error).toMatch(/restricted|not found/i);

    const barredNa = await runAsTestActor(
      'P-000006',
      () =>
        recordKeyDateNotApplicableRecord(
          {
            matterId: barrierDraftId,
            keyDateTypeId: 'limitation',
            reason: 'Barred user attempt',
          },
          'P-000006',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(barredNa.ok).toBe(false);
    expect(barredNa.error).toMatch(/restricted|not found/i);

    // 5c. Pure staff matter (employee client P-000004) excluding P-000006
    const staffDraftRes = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: 'B39 Staff Draft Matter',
            clientId: 'P-000004',
            practiceAreaId: 'work_type.dispute_resolution',
            workTypeSubcategoryId:
              'work_type.dispute_resolution_pre_action_correspondence',
            matterTypeId: 'matter_type.litigation',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000001',
            teamMemberIds: ['P-000001'],
            parties: [],
            conflictCheckRecord: makeConflictRecord(
              'P-000001',
              'Rhian Morgan',
              'In progress',
            ),
            riskAssessment: { answers: {} },
          },
          { byId: 'P-000001', saveMode: 'draft' },
        ),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(staffDraftRes.errors).toBeUndefined();
    expect(staffDraftRes.matter?.isStaffMatter).toBe(true);
    const staffDraftId = staffDraftRes.matter!.id;

    const staffBarredKd = await runAsTestActor(
      'P-000006',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: staffDraftId,
            keyDateTypeId: 'limitation',
            dueDate: '2028-05-01',
            source: 'manual',
            responsiblePersonIds: ['P-000006'],
          },
          'P-000006',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(staffBarredKd.ok).toBe(false);
    expect(staffBarredKd.error).toMatch(/restricted|not found/i);

    const staffBarredNa = await runAsTestActor(
      'P-000006',
      () =>
        recordKeyDateNotApplicableRecord(
          {
            matterId: staffDraftId,
            keyDateTypeId: 'limitation',
            reason: 'Staff matter unauthorised attempt',
          },
          'P-000006',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(staffBarredNa.ok).toBe(false);
    expect(staffBarredNa.error).toMatch(/restricted|not found/i);

    // 5d. Authorised actors write key date + Not applicable on drafts and emit audit records
    const mark = await markAuditPosition();
    const authKd = await runAsTestActor(
      'P-000002',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: barrierDraftId,
            keyDateTypeId: 'limitation',
            dueDate: '2028-07-01',
            source: 'manual',
            responsiblePersonIds: ['P-000002'],
          },
          'P-000002',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(authKd.ok).toBe(true);

    const authNa = await runAsTestActor(
      'P-000001',
      () =>
        recordKeyDateNotApplicableRecord(
          {
            matterId: staffDraftId,
            keyDateTypeId: 'limitation',
            reason: 'Staff claim settled before statutory limitation',
          },
          'P-000001',
        ),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(authNa.ok).toBe(true);

    const newAudits = await auditEntriesSince(mark);
    expect(
      newAudits.some(
        (a) =>
          a.recordId === authKd.keyDate!.id &&
          (a.action === 'keydate-propose' || a.action === 'keydate-create'),
      ),
    ).toBe(true);
    expect(
      newAudits.some(
        (a) =>
          a.recordId === `${staffDraftId}:limitation` &&
          a.action === 'keydate-not-applicable',
      ),
    ).toBe(true);
  });

  it('6. Two-tenant isolation (Rule 9): Tenant A cannot add a key date or N/A record to Tenant B draft via tampered matter ID and forged tenant claims are refused', async () => {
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
        sub: 'P-000002',
        name: 'Alpha Fee Earner',
        email: 'fe@tenant-alpha.example',
        tenantId: 'tenant-alpha',
        roles: ['fee_earner', 'partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'b39-alpha',
    });
    const ctxBravo = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000002',
        name: 'Bravo Fee Earner',
        email: 'fe@tenant-bravo.example',
        tenantId: 'tenant-bravo',
        roles: ['fee_earner', 'partner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'b39-bravo',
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

      // Create draft matter in Tenant Bravo only
      setActiveTenantConfigForTesting(bravoRaw, {});
      setTestActorSession('P-000002', {
        tenantId: 'tenant-bravo',
        roles: ['fee_earner', 'partner'],
        mfaVerified: true,
      });
      const bravoDraftRes = await runAsTestActor(
        'P-000002',
        () =>
          saveMatterRecord(
            {
              title: 'Tenant Bravo Draft Matter Only',
              clientId: 'O-000001',
              practiceAreaId: 'work_type.dispute_resolution',
              workTypeSubcategoryId:
                'work_type.dispute_resolution_pre_action_correspondence',
              matterTypeId: 'matter_type.litigation',
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000002',
              teamMemberIds: ['P-000001', 'P-000002'],
              parties: [],
              conflictCheckRecord: makeConflictRecord(
                'P-000002',
                'Dafydd Evans',
                'In progress',
              ),
              riskAssessment: { answers: {} },
            },
            { byId: 'P-000002', saveMode: 'draft' },
          ),
        { tenantId: 'tenant-bravo', roles: ['fee_earner', 'partner'], mfaVerified: true },
      );
      expect(bravoDraftRes.errors).toBeUndefined();
      const bravoDraftId = bravoDraftRes.matter!.id;

      // Switch to Tenant Alpha and tamper using Bravo's draft matter ID
      setActiveTenantConfigForTesting(alphaRaw, {});
      setTestActorSession('P-000002', {
        tenantId: 'tenant-alpha',
        roles: ['fee_earner', 'partner'],
        mfaVerified: true,
      });
      const crossKd = await runAsTestActor(
        'P-000002',
        () =>
          createOrProposeKeyDateRecord(
            {
              matterId: bravoDraftId,
              keyDateTypeId: 'limitation',
              dueDate: '2028-10-01',
              source: 'manual',
              responsiblePersonIds: ['P-000002'],
            },
            'P-000002',
          ),
        { tenantId: 'tenant-alpha', roles: ['fee_earner', 'partner'], mfaVerified: true },
      );
      expect(crossKd.ok).toBe(false);

      const crossNa = await runAsTestActor(
        'P-000002',
        () =>
          recordKeyDateNotApplicableRecord(
            {
              matterId: bravoDraftId,
              keyDateTypeId: 'limitation',
              reason: 'Cross-tenant tamper attempt',
            },
            'P-000002',
          ),
        { tenantId: 'tenant-alpha', roles: ['fee_earner', 'partner'], mfaVerified: true },
      );
      expect(crossNa.ok).toBe(false);

      // Verify Tenant Bravo remains untouched
      const kdRepo = getKeyDateRepository();
      const bravoKds = await kdRepo.listKeyDatesForMatter(
        ctxBravo,
        bravoDraftId,
        'P-000002',
        { hasRestrictedMatterAccess: true },
      );
      const bravoNas = await kdRepo.listNotApplicableForMatter(
        ctxBravo,
        bravoDraftId,
        'P-000002',
        { hasRestrictedMatterAccess: true },
      );
      expect(bravoKds).toHaveLength(0);
      expect(bravoNas).toHaveLength(0);

      // Forged OIDC claim & forged tenant override / session tenant claim rejection
      expect(() =>
        resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: false as unknown as true,
            sub: 'P-000002',
            name: 'Forged Actor',
            email: 'forged@tenant-bravo.example',
            tenantId: 'tenant-bravo',
            roles: ['partner'],
            mfaVerified: true,
          },
          hostingMode: 'multi_tenant',
          environment: 'test',
          correlationId: 'b39-forged-token',
        }),
      ).toThrow(/TENANCY_AUTH_ERROR/i);

      expect(() =>
        resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: 'P-000002',
            name: 'Alpha Fee Earner',
            email: 'fe@tenant-alpha.example',
            tenantId: 'tenant-alpha',
            roles: ['fee_earner', 'partner'],
            mfaVerified: true,
          },
          hostingMode: 'multi_tenant',
          environment: 'test',
          correlationId: 'b39-forged-override',
          untrustedRequestTenantOverride: 'tenant-bravo',
        }),
      ).toThrow(/TENANCY_FORGERY_DETECTED/i);

      const forgedSessionKd = await runAsTestActor(
        'P-000002',
        () =>
          createOrProposeKeyDateRecord(
            {
              matterId: bravoDraftId,
              keyDateTypeId: 'limitation',
              dueDate: '2028-10-01',
              source: 'manual',
              responsiblePersonIds: ['P-000002'],
            },
            'P-000002',
          ),
        { tenantId: 'tenant-bravo', roles: ['fee_earner', 'partner'], mfaVerified: true },
      );
      expect(forgedSessionKd.ok).toBe(false);
      expect(forgedSessionKd.error).toMatch(
        /Unknown or unauthenticated user|TENANCY_FORGERY_DETECTED/i,
      );

      const forgedSessionOpen = await runAsTestActor(
        'P-000002',
        () => openProspectiveMatterRecord(bravoDraftId, 'P-000002'),
        { tenantId: 'tenant-bravo', roles: ['partner'], mfaVerified: true },
      );
      expect(forgedSessionOpen.ok).toBe(false);
      if (!forgedSessionOpen.ok) {
        expect(forgedSessionOpen.error).toMatch(
          /The requested register operation could not be completed|TENANCY_FORGERY_DETECTED/i,
        );
      }

      const alphaMatters = await new TenantMatterRepository({
        poolManager,
      }).listVisibleMatters<Matter>(ctxAlpha, {
        viewerId: 'P-000002',
        hasRestrictedMatterAccess: true,
      });
      expect(
        alphaMatters.some((m) => m.title === 'Tenant Bravo Draft Matter Only'),
      ).toBe(false);
    } finally {
      setTestActorSession(null);
      setActiveTenantConfigForTesting(null);
      await poolManager.closeAllPools();
    }
  }, 45_000);

  it('7. R955: High-risk Stage 2 Risk & Compliance approval keeps Dispute Resolution matter Prospective while Limitation date is missing, then Open matter opens it', async () => {
    const store = loadCommittedSeedStore();
    const activeStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'active',
    )!.id;
    const prospectiveStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'prospective',
    )!.id;

    const saveRes = await runAsTestActor(
      'P-000002',
      () =>
        saveMatterRecord(
          {
            title: 'B39 R955 High-Risk DR Compliance Approval Matter',
            clientId: 'O-000001',
            practiceAreaId: 'work_type.dispute_resolution',
            workTypeSubcategoryId:
              'work_type.dispute_resolution_pre_action_correspondence',
            matterTypeId: 'matter_type.litigation',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
            parties: [],
            feeEstimateGbp: 10_000,
            agreedFeeCapGbp: 10_000,
            conflictCheckRecord: makeConflictRecord('P-000002', 'Dafydd Evans', 'Cleared'),
            riskAssessment: {
              answers: HIGH_RISK_ANSWERS,
              followUps: HIGH_RISK_FOLLOW_UPS,
            },
          },
          { byId: 'P-000002', saveMode: 'submit_cleared' },
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(saveRes.errors).toBeUndefined();
    const matter = saveRes.matter!;
    expect(matter.matterStatusId).toBe(prospectiveStatusId);
    expect(matter.openedAt).toBeNull();

    for (const key of ['cdd_complete', 'engagement_signed', 'funds_on_account'] as const) {
      const ovrRes = await runAsTestActor(
        'P-000001',
        () =>
          overrideMatterOpeningPreconditionRecord(
            {
              matterId: matter.id,
              preconditionKey: key,
              reason: `Partner override for ${key} in B39 R955 HRO test.`,
            },
            'P-000001',
          ),
        { roles: ['partner'], mfaVerified: true },
      );
      expect(!isActionDenied(ovrRes) && ovrRes.ok).toBe(true);
    }

    const regRepo = new TenantRegisterRepository();
    const hroRecords = await regRepo.listVisibleRegisterRecords(
      testTenantCtx('P-000004'),
      'P-000004',
      {
        includeRestricted: true,
        registerTypeKey: 'high_risk_opening',
        matterId: matter.id,
      },
    );
    const activeHro = hroRecords.find((r) => r.status === 'pending_partner');
    expect(activeHro).toBeDefined();

    const step1 = await runAsTestActor(
      'P-000038',
      () =>
        transitionRegisterRecordService(
          {
            recordId: activeHro!.id,
            transitionKey: 'partner_approve',
            comment: 'Independent Stage 1 partner approval for B39 R955.',
          },
          'P-000038',
        ),
      { roles: ['managing_partner', 'partner'], mfaVerified: false },
    );
    expect(step1.ok).toBe(true);
    if (step1.ok) {
      expect(step1.record.status).toBe('pending_compliance');
    }

    const step2 = await runAsTestActor(
      'P-000003',
      () =>
        transitionRegisterRecordService(
          {
            recordId: activeHro!.id,
            transitionKey: 'compliance_approve',
            comment: 'Independent Stage 2 Risk & Compliance approval for B39 R955.',
          },
          'P-000003',
        ),
      { roles: ['risk_compliance'], mfaVerified: false },
    );
    expect(step2.ok).toBe(true);
    if (step2.ok) {
      expect(step2.record.status).toBe('approved');
    }

    // Matter must stay Prospective with no opening date because Limitation date is missing
    const afterComplianceMatter = await getMatterRepository().getMatterById<Matter>(
      testTenantCtx('P-000001'),
      matter.id,
    );
    expect(afterComplianceMatter?.matterStatusId).toBe(prospectiveStatusId);
    expect(afterComplianceMatter?.openedAt).toBeNull();
    expect(
      (afterComplianceMatter?.fieldValues?.['matterOpeningGate'] as
        | { allowProceed?: boolean }
        | undefined)?.allowProceed,
    ).toBe(false);

    const gateAfterCompliance = await runAsTestActor(
      'P-000002',
      () => getMatterOpeningGateStateRecord(matter.id, 'P-000002'),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(!isActionDenied(gateAfterCompliance) && gateAfterCompliance.ok).toBe(true);
    if (!isActionDenied(gateAfterCompliance) && gateAfterCompliance.ok) {
      expect(gateAfterCompliance.isProspective).toBe(true);
      expect(gateAfterCompliance.evaluation.canOpen).toBe(true);
      expect(gateAfterCompliance.missingRequiredKeyDateTypes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'limitation', label: 'Limitation date' }),
        ]),
      );
    }

    const blockedOpen = await runAsTestActor(
      'P-000001',
      () => openProspectiveMatterRecord(matter.id, 'P-000001'),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(!isActionDenied(blockedOpen) && !blockedOpen.ok).toBe(true);
    if (!isActionDenied(blockedOpen) && !blockedOpen.ok) {
      expect(blockedOpen.code).toBe('MATTER_OPENING_GATE_BLOCKED');
      expect(blockedOpen.errors?.keyDates).toMatch(/Limitation date/i);
    }

    const addKdRes = await runAsTestActor(
      'P-000002',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: matter.id,
            keyDateTypeId: 'limitation',
            title: 'Limitation date',
            dueDate: '2028-06-15',
            source: 'manual',
            responsiblePersonIds: ['P-000002'],
          },
          'P-000002',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(addKdRes.ok).toBe(true);

    const openedRes = await runAsTestActor(
      'P-000001',
      () => openProspectiveMatterRecord(matter.id, 'P-000001'),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(!isActionDenied(openedRes) && openedRes.ok).toBe(true);
    if (!isActionDenied(openedRes) && openedRes.ok) {
      expect(openedRes.matter.matterStatusId).toBe(activeStatusId);
      expect(openedRes.matter.openedAt).toBeTruthy();
    }
  });

  it('8. R955: Partner costs sign-off keeps Dispute Resolution matter Prospective while Limitation date is missing, then Open matter opens it', async () => {
    const store = loadCommittedSeedStore();
    const activeStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'active',
    )!.id;
    const prospectiveStatusId = store.values.find(
      (v) => v.listKey === 'matter_status' && v.systemKey === 'prospective',
    )!.id;

    const saveRes = await runAsTestActor(
      'P-000002',
      () =>
        saveMatterRecord(
          {
            title: 'B39 R955 Costs Sign-Off DR Matter',
            clientId: 'O-000001',
            practiceAreaId: 'work_type.dispute_resolution',
            workTypeSubcategoryId:
              'work_type.dispute_resolution_pre_action_correspondence',
            matterTypeId: 'matter_type.litigation',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
            parties: [],
            feeEstimateGbp: 10_000,
            agreedFeeCapGbp: 10_000,
            conflictCheckRecord: makeConflictRecord('P-000002', 'Dafydd Evans', 'Cleared'),
            riskAssessment: { answers: BASE_LOW_RISK_ANSWERS },
          },
          { byId: 'P-000002', saveMode: 'submit_cleared' },
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(saveRes.errors).toBeUndefined();
    const matter = saveRes.matter!;
    expect(matter.matterStatusId).toBe(prospectiveStatusId);

    for (const key of ['engagement_signed', 'funds_on_account'] as const) {
      const ovrRes = await runAsTestActor(
        'P-000001',
        () =>
          overrideMatterOpeningPreconditionRecord(
            {
              matterId: matter.id,
              preconditionKey: key,
              reason: `Partner override for ${key} in B39 R955 costs sign-off test.`,
            },
            'P-000001',
          ),
        { roles: ['partner'], mfaVerified: true },
      );
      expect(!isActionDenied(ovrRes) && ovrRes.ok).toBe(true);
    }

    // Raise fee estimate above the £25,000 partner costs-governance threshold on the Prospective matter
    const reloaded = await getMatterRepository().getMatterById<Matter>(
      testTenantCtx('P-000001'),
      matter.id,
    );
    const raisedRes = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            ...reloaded!,
            feeEstimateGbp: 30_000,
            agreedFeeCapGbp: 30_000,
            riskAssessment: { answers: BASE_LOW_RISK_ANSWERS },
          },
          {
            id: matter.id,
            byId: 'P-000001',
            saveMode: 'draft',
            estimateChangeReason: 'Raised estimate above sign-off threshold for B39 R955 test.',
          },
        ),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(raisedRes.errors).toBeUndefined();
    expect(raisedRes.matter?.matterStatusId).toBe(prospectiveStatusId);

    // Partner signs off costs -> all non-key-date Stage 1 checks pass, yet missing Limitation date keeps it Prospective
    const signOffRes = await runAsTestActor(
      'P-000001',
      () =>
        signOffMatterCostsRecord(
          matter.id,
          'P-000001',
          'Partner costs sign-off recorded in B39 R955 test.',
        ),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(signOffRes.errors).toBeUndefined();
    expect(signOffRes.matter).not.toBeNull();
    expect(signOffRes.matter!.matterStatusId).toBe(prospectiveStatusId);
    expect(signOffRes.matter!.openedAt).toBeNull();
    expect((signOffRes.warnings ?? []).join(' ')).toMatch(/Limitation date/i);

    const gateAfterSignOff = await runAsTestActor(
      'P-000002',
      () => getMatterOpeningGateStateRecord(matter.id, 'P-000002'),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(!isActionDenied(gateAfterSignOff) && gateAfterSignOff.ok).toBe(true);
    if (!isActionDenied(gateAfterSignOff) && gateAfterSignOff.ok) {
      expect(gateAfterSignOff.isProspective).toBe(true);
      expect(gateAfterSignOff.evaluation.canOpen).toBe(true);
      expect(gateAfterSignOff.missingRequiredKeyDateTypes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'limitation', label: 'Limitation date' }),
        ]),
      );
    }

    const addKdRes = await runAsTestActor(
      'P-000002',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: matter.id,
            keyDateTypeId: 'limitation',
            title: 'Limitation date',
            dueDate: '2028-06-15',
            source: 'manual',
            responsiblePersonIds: ['P-000002'],
          },
          'P-000002',
        ),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    expect(addKdRes.ok).toBe(true);

    const openedRes = await runAsTestActor(
      'P-000001',
      () => openProspectiveMatterRecord(matter.id, 'P-000001'),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(!isActionDenied(openedRes) && openedRes.ok).toBe(true);
    if (!isActionDenied(openedRes) && openedRes.ok) {
      expect(openedRes.matter.matterStatusId).toBe(activeStatusId);
      expect(openedRes.matter.openedAt).toBeTruthy();
    }
  });
});
