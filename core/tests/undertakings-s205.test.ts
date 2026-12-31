import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTER_DOMAIN_ERROR_CODES,
  TenantMatterRepository,
  TenantRegisterRepository,
  TenantTaskWorkflowRepository,
  assertNoImmutableRegisterFieldChanges,
  evaluateRegisterDueAndReviewReminders,
  CORE_REGISTER_TYPES,
  DEFAULT_REGISTERS_CONFIG,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import {
  createRegisterRecordService,
  executeRegisterRemindersForTenant,
  resetAllDemoData,
  transitionRegisterRecordService,
  updateRegisterRecordDetailsService,
  uploadEvidenceArtifactRecord,
} from '@/server/services';
import { transferUndertakingOwnerService } from '@/server/undertakingServices';
import { executeTaskRemindersForTenant } from '@/server/taskReminderServices';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';
import type { Matter } from '@/domain/types';

function makeCtx(
  tenantId: string,
  actorId: string,
  roles: readonly string[],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Test ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-s205-und-${tenantId}-${actorId}`,
  });
}

async function asActor<R>(
  actorId: string,
  fn: () => Promise<R>,
  options?: { tenantId?: string; roles?: readonly string[]; mfaVerified?: boolean },
): Promise<R> {
  setTestActorSession(actorId, options);
  try {
    return await runAsTestActor(actorId, fn, options);
  } finally {
    setTestActorSession(null);
  }
}

const VALID_PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);
const VALID_DOCX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

describe('S2-05: Undertakings discharge evidence, auto-overdue, catch-up, R1089 & owner transfer', () => {
  const tenantA = 'not-a-law-firm';
  const tenantB = 'pembroke-vaughan';
  const adminId = 'P-000009'; // Finance Manager (no undertaking:manage)
  const partnerId = 'P-000001';
  const feeEarnerId = 'P-000002';
  const jobActor = 'system:register-reminders';

  const ctxAReg = makeCtx(tenantA, jobActor, ['register:run_reminders']);
  const ctxATask = makeCtx(tenantA, 'system:task-reminders', ['task:run_reminders']);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'));
    await resetAllDemoData(partnerId, testDataResetContext());
  });

  afterEach(() => {
    vi.useRealTimers();
    setTestActorSession(null);
    vi.restoreAllMocks();
  });

  it('requires clean undertaking_discharge evidence belonging to this undertaking (PDF & DOCX allowed, cross-record refused, non-undertaking refused)', async () => {
    const u1Res = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Evidence undertaking 1',
          fieldValues: {
            recipientName: 'Example Lender',
            undertakingTerms: 'Hold title deeds.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(u1Res.ok).toBe(true);
    if (!u1Res.ok) throw new Error('Expected u1 created');

    const u2Res = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Evidence undertaking 2',
          fieldValues: {
            recipientName: 'Other Lender',
            undertakingTerms: 'Hold release letter.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(u2Res.ok).toBe(true);
    if (!u2Res.ok) throw new Error('Expected u2 created');

    // Non-undertaking register record must refuse undertaking_discharge upload
    const cmpRes = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'complaint',
          title: 'Complaint test',
          fieldValues: {
            complainantName: 'Invented Client',
            complaintSummary: 'Slow reply.',
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'risk_compliance'] },
    );
    expect(cmpRes.ok).toBe(true);
    if (!cmpRes.ok) throw new Error('Expected complaint created');

    const wrongTypeUpload = await asActor(
      partnerId,
      () =>
        uploadEvidenceArtifactRecord(
          {
            subjectType: 'register',
            subjectId: cmpRes.record.id,
            purpose: 'undertaking_discharge',
            fileName: 'wrong.pdf',
            contentType: 'application/pdf',
            bytes: VALID_PDF_BYTES,
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(wrongTypeUpload.ok).toBe(false);

    // Discharge without evidence -> refused
    const noEvDischarge = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: u1Res.record.id,
          transitionKey: 'discharge',
          comment: 'No file attached',
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(noEvDischarge.ok).toBe(false);
    if (!noEvDischarge.ok) {
      expect(noEvDischarge.code).toBe(
        REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED,
      );
    }

    // Upload PDF for u1 and DOCX for u2
    const pdfUp = await asActor(
      partnerId,
      () =>
        uploadEvidenceArtifactRecord(
          {
            subjectType: 'register',
            subjectId: u1Res.record.id,
            purpose: 'undertaking_discharge',
            fileName: 'discharge-1.pdf',
            contentType: 'application/pdf',
            bytes: VALID_PDF_BYTES,
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(pdfUp.ok, pdfUp.ok ? '' : pdfUp.message).toBe(true);
    if (!pdfUp.ok) throw new Error('Expected PDF upload ok');

    const docxUp = await asActor(
      partnerId,
      () =>
        uploadEvidenceArtifactRecord(
          {
            subjectType: 'register',
            subjectId: u2Res.record.id,
            purpose: 'undertaking_discharge',
            fileName: 'discharge-2.docx',
            contentType:
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            bytes: VALID_DOCX_BYTES,
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(docxUp.ok, docxUp.ok ? '' : docxUp.message).toBe(true);
    if (!docxUp.ok) throw new Error('Expected DOCX upload ok');

    // Cross-record ref refusal: discharging u1 citing u2's DOCX MUST fail
    const crossRefDischarge = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: u1Res.record.id,
          transitionKey: 'discharge',
          fieldUpdates: { dischargeEvidenceRefs: [docxUp.evidenceRef] },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(crossRefDischarge.ok).toBe(false);
    if (!crossRefDischarge.ok) {
      expect(crossRefDischarge.code).toBe(
        REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED,
      );
    }

    // Valid discharge with own file (PDF on u1, DOCX on u2)
    const ok1 = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: u1Res.record.id,
          transitionKey: 'discharge',
          fieldUpdates: { dischargeEvidenceRefs: [pdfUp.evidenceRef] },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(ok1.ok, ok1.ok ? '' : ok1.message).toBe(true);
    if (ok1.ok) expect(ok1.record.status).toBe('discharged');

    const ok2 = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: u2Res.record.id,
          transitionKey: 'discharge',
          fieldUpdates: { dischargeEvidenceRefs: [docxUp.evidenceRef] },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(ok2.ok, ok2.ok ? '' : ok2.message).toBe(true);
    if (ok2.ok) expect(ok2.record.status).toBe('discharged');
  });

  it('R1089: skips due-date reminders with NO marker row for undertakings 3 days overdue at rollout run daily to 8 days overdue, still marks overdue & blocks closure, keeps review reminders, and re-arms when moved forward', async () => {
    const regRepo = new TenantRegisterRepository();
    const matterRepo = new TenantMatterRepository();
    const matters = await matterRepo.listAllMattersUnfiltered<Matter>(ctxAReg);
    const activeMatter = matters.find(
      (m) => m.matterStatusId === 'matter_status.active' && !m.isStaffMatter && !m.hasEthicalWall,
    );
    if (!activeMatter) throw new Error('Expected active matter');

    // Create undertaking on 2026-12-01 due on 2026-12-07 (3 days overdue at rollout on 2026-12-10)
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
    const uRes = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Pre-rollout overdue undertaking',
          matterId: activeMatter.id,
          dueAt: '2026-12-07T12:00:00.000Z',
          reviewAt: '2026-12-10T12:00:00.000Z',
          fieldValues: {
            recipientName: 'Pre-rollout Beneficiary',
            undertakingTerms: 'Historic undertaking.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(uRes.ok).toBe(true);
    if (!uRes.ok) throw new Error('Expected uRes ok');

    // Advance to rollout date 2026-12-10 (3 days overdue) and run daily through 2026-12-15 (8 days overdue)
    for (let day = 10; day <= 15; day++) {
      vi.setSystemTime(new Date(`2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`));
      const outcome = await executeRegisterRemindersForTenant(ctxAReg, {
        triggerSource: 'manual',
        triggeredById: jobActor,
        defaultRunHourLocal: 8,
      });
      expect(outcome.outcome).toBe('executed');
    }

    // Status became overdue, review reminder fired on 2026-12-10, ZERO due-date reminders fired, NO due marker row written!
    const after = await regRepo.getRegisterRecordById(ctxAReg, uRes.record.id, {
      includeRestricted: true,
    });
    expect(after?.status).toBe('overdue');

    const states = await regRepo.listReminderStatesForTenant(ctxAReg);
    const dueStates = states.filter(
      (s) => s.registerRecordId === uRes.record.id && s.triggerKind === 'due',
    );
    expect(dueStates).toHaveLength(0);

    const reviewStates = states.filter(
      (s) => s.registerRecordId === uRes.record.id && s.triggerKind === 'review',
    );
    expect(reviewStates.length).toBeGreaterThanOrEqual(1);

    // Still blocks closure
    const closureCount = await regRepo.countOpenUndertakingsForMatter(
      ctxAReg,
      activeMatter.id,
      partnerId,
      { hasRestrictedMatterAccess: true },
    );
    expect(closureCount.visibleOpenItems.some((u) => u.id === uRes.record.id)).toBe(true);

    // Move dueAt forward to 2026-12-22 (7 days from 2026-12-15) -> returns to open and re-arms due reminders cleanly!
    const upd = await asActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService({
          recordId: uRes.record.id,
          dueAt: '2026-12-22T12:00:00.000Z',
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(upd.ok).toBe(true);
    if (upd.ok) expect(upd.record.status).toBe('open');

    await executeRegisterRemindersForTenant(ctxAReg, {
      triggerSource: 'manual',
      triggeredById: jobActor,
      defaultRunHourLocal: 8,
    });
    const rearmedDueStates = (await regRepo.listReminderStatesForTenant(ctxAReg)).filter(
      (s) => s.registerRecordId === uRes.record.id && s.triggerKind === 'due',
    );
    expect(rearmedDueStates).toHaveLength(1);

    // task-reminders remains completely unaffected
    const taskRun = await executeTaskRemindersForTenant(ctxATask, {
      triggerSource: 'manual',
      triggeredById: 'system:task-reminders',
      defaultRunHourLocal: 8,
    });
    expect(taskRun.outcome).toBe('executed');
  });

  it('auto-transitions varied->overdue on closed matter, restores varied on forward dueAt edit, supports catch-up with unsorted stages and real daysRemaining, and enforces owner transfer + immutable givenByPersonId', async () => {
    const matterRepo = new TenantMatterRepository();
    const matters = await matterRepo.listAllMattersUnfiltered<Matter>(ctxAReg);
    const activeMatter = matters.find(
      (m) => m.matterStatusId === 'matter_status.active' && !m.isStaffMatter && !m.hasEthicalWall,
    );
    if (!activeMatter) throw new Error('Expected active matter');

    // Unsorted stage list catch-up test (domain unit)
    const unsortedStages = evaluateRegisterDueAndReviewReminders({
      record: {
        id: 'REG-CATCHUP-1',
        tenantId: tenantA,
        registerTypeKey: 'undertaking',
        reference: 'UND-CATCHUP',
        title: 'Unsorted catch-up test',
        status: 'open',
        ownerId: partnerId,
        createdById: partnerId,
        matterId: null,
        enquiryId: null,
        personId: null,
        organisationId: null,
        assignedApproverId: null,
        decidedById: null,
        decidedAt: null,
        updatedById: partnerId,
        dueAt: '2026-12-13T12:00:00.000Z', // 3 days remaining from 2026-12-10
        reviewAt: null,
        reminderScheduleDays: [14, 1, 7, 0, -7, -1],
        fieldValues: {},
        rowVersion: 1,
        createdAt: '2026-12-09T10:00:00.000Z',
        updatedAt: '2026-12-09T10:00:00.000Z',
      },
      registerType: CORE_REGISTER_TYPES.undertaking,
      registersConfig: DEFAULT_REGISTERS_CONFIG,
      localDateYmd: '2026-12-10',
      timeZone: 'Europe/London',
    });
    expect(unsortedStages).toHaveLength(1);
    expect(unsortedStages[0]?.stageDaysBefore).toBe(7); // smallest offset >= 3
    expect(unsortedStages[0]?.daysRemaining).toBe(3); // real days remaining!
    expect(unsortedStages[0]?.idempotencyKey).toBe('REG-CATCHUP-1:due:7:2026-12-13');

    // Non-undertaking keeps exact match (3 is not in [14, 7, 1, 0, -1])
    const nonUndStages = evaluateRegisterDueAndReviewReminders({
      record: {
        id: 'REG-CMP-EXACT',
        tenantId: tenantA,
        registerTypeKey: 'complaint',
        reference: 'CMP-EXACT',
        title: 'Exact only test',
        status: 'open',
        ownerId: partnerId,
        createdById: partnerId,
        matterId: null,
        enquiryId: null,
        personId: null,
        organisationId: null,
        assignedApproverId: null,
        decidedById: null,
        decidedAt: null,
        updatedById: partnerId,
        reminderScheduleDays: null,
        dueAt: '2026-12-13T12:00:00.000Z',
        reviewAt: null,
        fieldValues: {},
        rowVersion: 1,
        createdAt: '2026-12-09T10:00:00.000Z',
        updatedAt: '2026-12-09T10:00:00.000Z',
      },
      registerType: CORE_REGISTER_TYPES.complaint,
      registersConfig: DEFAULT_REGISTERS_CONFIG,
      localDateYmd: '2026-12-10',
      timeZone: 'Europe/London',
    });
    expect(nonUndStages).toHaveLength(0);

    // Create undertaking on 2026-12-10 due 2026-12-12, vary it, close matter directly, advance past due
    const uRes = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Varied undertaking on closed matter',
          matterId: activeMatter.id,
          dueAt: '2026-12-12T12:00:00.000Z',
          fieldValues: {
            recipientName: 'Closed Matter Beneficiary',
            undertakingTerms: 'Hold funds after close.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(uRes.ok).toBe(true);
    if (!uRes.ok) throw new Error('Expected undertaking created');

    const varyRes = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: uRes.record.id,
          transitionKey: 'vary',
          comment: 'Extended slightly by consent',
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(varyRes.ok).toBe(true);

    // Reject changing givenByPersonId on BOTH edit AND transition fieldUpdates
    expect(() =>
      assertNoImmutableRegisterFieldChanges({
        registerTypeKey: 'undertaking',
        existingFieldValues: { givenByPersonId: partnerId },
        incomingFieldUpdates: { givenByPersonId: feeEarnerId },
      }),
    ).toThrow(/REGISTER_IMMUTABLE_FIELD/);

    const badTransitionGiver = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: uRes.record.id,
          transitionKey: 'vary',
          comment: 'Attempt giver overwrite via transition',
          fieldUpdates: { givenByPersonId: feeEarnerId },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(badTransitionGiver.ok).toBe(false);

    const badEditGiver = await asActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService({
          recordId: uRes.record.id,
          fieldValues: { givenByPersonId: feeEarnerId },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(badEditGiver.ok).toBe(false);

    // Simulate legacy closed matter
    await matterRepo.withTenantTransaction(ctxAReg, async (tx) => {
      await tx.query(
        `UPDATE public.matters SET status_id = 'matter_status.closed', closed_on = '2026-12-10' WHERE tenant_id = $1 AND id = $2`,
        [tenantA, activeMatter.id],
      );
    });

    // Advance to 2026-12-14 -> auto-transitions varied -> overdue even on closed matter!
    vi.setSystemTime(new Date('2026-12-14T10:00:00.000Z'));
    await executeRegisterRemindersForTenant(ctxAReg, {
      triggerSource: 'manual',
      triggeredById: jobActor,
      defaultRunHourLocal: 8,
    });
    const regRepo = new TenantRegisterRepository();
    const afterOverdue = await regRepo.getRegisterRecordById(ctxAReg, uRes.record.id, {
      includeRestricted: true,
    });
    expect(afterOverdue?.status).toBe('overdue');

    // Editing due_at forward on closed matter MUST be allowed and restore 'varied' (NOT 'open'!)
    const forwardRes = await asActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService({
          recordId: uRes.record.id,
          dueAt: '2026-12-28T12:00:00.000Z',
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(forwardRes.ok, forwardRes.ok ? '' : forwardRes.message).toBe(true);
    if (forwardRes.ok) {
      expect(forwardRes.record.status).toBe('varied');
    }

    // Reopen transition on closed matter MUST be refused
    const reopenBlocked = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: uRes.record.id,
          transitionKey: 'reopen',
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(reopenBlocked.ok).toBe(false);

    // Transfer owner on closed matter to admin (no undertaking:manage) MUST be refused
    const transferToAdmin = await asActor(
      partnerId,
      () =>
        transferUndertakingOwnerService(
          { recordId: uRes.record.id, newOwnerId: adminId },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(transferToAdmin.ok).toBe(false);
    if (!transferToAdmin.ok) {
      expect(transferToAdmin.code).toBe('FORBIDDEN');
    }

    // Transfer owner on no-matter undertaking to fee earner works
    const freeUnd = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Firm-level undertaking',
          fieldValues: {
            recipientName: 'Law Society',
            undertakingTerms: 'No matter linked.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(freeUnd.ok).toBe(true);
    if (!freeUnd.ok) throw new Error('Expected free undertaking created');
    const transferOk = await asActor(
      partnerId,
      () =>
        transferUndertakingOwnerService(
          { recordId: freeUnd.record.id, newOwnerId: feeEarnerId, reason: 'Workload balancing' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(transferOk.ok, transferOk.ok ? '' : transferOk.message).toBe(true);
    if (transferOk.ok) {
      expect(transferOk.record.ownerId).toBe(feeEarnerId);
    }

    // Forged tenant claim rejection
    const forgedCtxB: TenantContext = { ...ctxAReg, tenantId: tenantB };
    const taskRepo = new TenantTaskWorkflowRepository();
    await expect(regRepo.listReminderCandidateRecords(forgedCtxB)).rejects.toThrow();
    await expect(taskRepo.listNotificationsForUser(forgedCtxB, partnerId)).rejects.toThrow();
  });

  it('rejects cross-tenant tampered recordId on transfer, cross-tenant discharge evidence, and enforces staff-matter restrictions on transfer (Rule 9)', async () => {
    const ctxA = makeCtx(tenantA, partnerId, ['partner', 'fee_earner']);
    const ctxB = makeCtx(tenantB, partnerId, ['partner', 'fee_earner']);
    const regRepo = new TenantRegisterRepository();
    const matterRepo = new TenantMatterRepository();

    // Seed an undertaking and a clean undertaking_discharge evidence row in tenant B
    const tenantBUndId = 'REG-S205-TB-XFER';
    const tenantBBlobKey = 'tenant-pembroke-vaughan-test/evidence/cross-tenant-release.pdf';
    const tenantBSha = 'a'.repeat(64);
    await regRepo.withTenantTransaction(ctxB, async (tx) => {
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, field_values_json, created_by_id, updated_by_id,
           created_at, updated_at, row_version
         ) VALUES (
           $1, $2, 'undertaking', 'UND-TB-001', 'Tenant B Undertaking', 'open',
           NULL, $3, jsonb_build_object('recipientName','TB Bank','undertakingTerms','TB Terms','givenByPersonId',$3::text),
           $3, $3, NOW(), NOW(), 1
         )`,
        [ctxB.tenantId, tenantBUndId, partnerId],
      );
      await tx.query(
        `INSERT INTO public.evidence_artifacts (
           tenant_id, id, subject_type, subject_id, purpose,
           blob_key, file_name, content_type, byte_size, sha256,
           scan_status, uploaded_by_person_id, uploaded_at
         ) VALUES (
           $1, 'EVD-S205-TB-001', 'register', $2, 'undertaking_discharge',
           $3, 'tb-release.pdf', 'application/pdf', 9, $4,
           'clean', $5, NOW()
         )`,
        [ctxB.tenantId, tenantBUndId, tenantBBlobKey, tenantBSha, partnerId],
      );
    });

    // 1. Cross-tenant tampered recordId passed to transferUndertakingOwnerService as tenant A -> NOT_FOUND
    const crossTenantTransfer = await asActor(
      partnerId,
      () =>
        transferUndertakingOwnerService(
          { recordId: tenantBUndId, newOwnerId: feeEarnerId },
          partnerId,
          { tenantCtx: ctxA },
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(crossTenantTransfer.ok).toBe(false);
    if (!crossTenantTransfer.ok) {
      expect(crossTenantTransfer.code).toBe('NOT_FOUND');
    }

    // 2. Cross-tenant discharge evidence submitted for tenant A undertaking -> UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED
    const uARes = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Tenant A Undertaking',
          fieldValues: {
            recipientName: 'TA Bank',
            undertakingTerms: 'TA Terms',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(uARes.ok).toBe(true);
    if (!uARes.ok) throw new Error('Expected tenant A undertaking created');

    const crossTenantDischarge = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: uARes.record.id,
          transitionKey: 'discharge',
          fieldUpdates: {
            dischargeEvidenceRefs: [
              {
                blobKey: tenantBBlobKey,
                sha256: tenantBSha,
                contentType: 'application/pdf',
                sizeBytes: 9,
                scanStatus: 'clean',
              },
            ],
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(crossTenantDischarge.ok).toBe(false);
    if (!crossTenantDischarge.ok) {
      expect(crossTenantDischarge.code).toBe(
        REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED,
      );
    }

    // 3. Staff-matter transfer checks (outsider cannot transfer; allowed owner cannot transfer to outsider; allowed -> allowed succeeds)
    const allowedThirdId = 'P-000003'; // Risk & Compliance (also holds fee_earner/partner in seed data)
    let staffMatterId = '';
    await matterRepo.withTenantTransaction(ctxA, async (tx) => {
      const mRes = await tx.query<{ id: string }>(
        `SELECT id FROM public.matters WHERE tenant_id = $1 AND client_id <> 'O-KEYDATE-STUB' ORDER BY id ASC LIMIT 1`,
        [ctxA.tenantId],
      );
      staffMatterId = mRes.rows[0]!.id;
      await tx.query(
        `UPDATE public.matters
         SET status_id = 'matter_status.active',
             is_staff_matter = TRUE,
             has_ethical_wall = FALSE,
             responsible_fee_earner_id = $3,
             responsible_partner_id = $3,
             supervisor_id = $3,
             restricted_access_user_ids_json = $4::jsonb,
             opening_record_json = jsonb_set(
               COALESCE(opening_record_json, '{}'::jsonb),
               '{hasRestrictedAccessUserIds}',
               'true'::jsonb
             )
         WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, staffMatterId, partnerId, JSON.stringify([partnerId, allowedThirdId])],
      );
    });

    const staffUndRes = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Staff Matter Undertaking',
          matterId: staffMatterId,
          fieldValues: {
            recipientName: 'Staff Counterparty',
            undertakingTerms: 'Staff matter undertaking.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(staffUndRes.ok).toBe(true);
    if (!staffUndRes.ok) throw new Error('Expected staff undertaking created');

    // (a) Outsider (P-000002, not in restrictedAccessUserIds) cannot transfer -> NOT_FOUND
    const outsiderAttempt = await asActor(
      feeEarnerId,
      () =>
        transferUndertakingOwnerService(
          { recordId: staffUndRes.record.id, newOwnerId: allowedThirdId },
          feeEarnerId,
        ),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    expect(outsiderAttempt.ok).toBe(false);
    if (!outsiderAttempt.ok) {
      expect(outsiderAttempt.code).toBe('NOT_FOUND');
    }

    // (b) Allowed owner cannot transfer to outsider (P-000002) -> FORBIDDEN
    const toOutsiderAttempt = await asActor(
      partnerId,
      () =>
        transferUndertakingOwnerService(
          { recordId: staffUndRes.record.id, newOwnerId: feeEarnerId },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(toOutsiderAttempt.ok).toBe(false);
    if (!toOutsiderAttempt.ok) {
      expect(toOutsiderAttempt.code).toBe('FORBIDDEN');
    }

    // (c) Allowed owner CAN transfer to another allowed employee holding undertaking:manage (P-000003)
    const toAllowedAttempt = await asActor(
      partnerId,
      () =>
        transferUndertakingOwnerService(
          { recordId: staffUndRes.record.id, newOwnerId: allowedThirdId, reason: 'Staff cover' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(toAllowedAttempt.ok, toAllowedAttempt.ok ? '' : toAllowedAttempt.message).toBe(true);
    if (toAllowedAttempt.ok) {
      expect(toAllowedAttempt.record.ownerId).toBe(allowedThirdId);
    }

    // Clean up tenant B synthetic rows
    await regRepo.withTenantTransaction(ctxB, async (tx) => {
      await tx.query(
        `DELETE FROM public.evidence_artifacts WHERE tenant_id = $1 AND id = 'EVD-S205-TB-001'`,
        [ctxB.tenantId],
      );
      await tx.query(
        `DELETE FROM public.register_records WHERE tenant_id = $1 AND id = $2`,
        [ctxB.tenantId, tenantBUndId],
      );
    });
  });
});
