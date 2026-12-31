import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTER_DOMAIN_ERROR_CODES,
  TenantRegisterRepository,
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
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';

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
    correlationId: `corr-s205-fixes-${tenantId}-${actorId}`,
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

describe('S2-05 fixes (R1094-R1100)', () => {
  const tenantA = 'not-a-law-firm';
  const partnerId = 'P-000001';
  const feeEarnerId = 'P-000002';
  const jobActor = 'system:register-reminders';

  const ctxAReg = makeCtx(tenantA, jobActor, ['register:run_reminders']);
  const ctxAPartner = makeCtx(tenantA, partnerId, ['partner', 'fee_earner']);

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

  it('R1094: overdue undertaking discharged between pre-TX read and lock stays discharged both without and with expectedRowVersion', async () => {
    const regRepo = new TenantRegisterRepository();

    const makeOverdueAndEvidence = async (label: string) => {
      const created = await asActor(
        partnerId,
        () =>
          createRegisterRecordService({
            registerTypeKey: 'undertaking',
            title: `R1094 ${label}`,
            dueAt: '2026-12-01T12:00:00.000Z',
            fieldValues: {
              recipientName: 'R1094 Counterparty',
              undertakingTerms: 'Hold funds to order.',
              givenByPersonId: partnerId,
            },
          }),
        { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
      );
      if (!created.ok) throw new Error(`Create failed: ${created.message}`);

      // Move to overdue via register-reminders
      await executeRegisterRemindersForTenant(ctxAReg, {
        triggerSource: 'manual',
        triggeredById: jobActor,
        defaultRunHourLocal: 8,
      });
      const overdueRec = await regRepo.getRegisterRecordById(ctxAPartner, created.record.id, {
        viewerId: partnerId,
        hasRestrictedMatterAccess: true,
      });
      expect(overdueRec?.status).toBe('overdue');

      const upload = await asActor(
        partnerId,
        () =>
          uploadEvidenceArtifactRecord(
            {
              subjectType: 'register',
              subjectId: created.record.id,
              purpose: 'undertaking_discharge',
              fileName: `${label}.pdf`,
              contentType: 'application/pdf',
              bytes: VALID_PDF_BYTES,
            },
            partnerId,
          ),
        { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
      );
      if (!upload.ok) throw new Error(`Upload failed: ${upload.message}`);
      return { record: overdueRec!, evidenceRef: upload.evidenceRef };
    };

    // Case 1: WITHOUT expectedRowVersion
    const case1 = await makeOverdueAndEvidence('no-version');
    const origUpdateInTx = TenantRegisterRepository.prototype.updateRegisterRecordDetailsInTx;
    let dischargedMidFlight1 = false;
    const spy1 = vi
      .spyOn(TenantRegisterRepository.prototype, 'updateRegisterRecordDetailsInTx')
      .mockImplementation(async function (this: TenantRegisterRepository, tx, ctx, params) {
        if (!dischargedMidFlight1 && params.recordId === case1.record.id) {
          dischargedMidFlight1 = true;
          // Simulate concurrent discharge committing right before this edit locks the row
          await regRepo.lockAndExecuteTransitionInTx(tx, ctx, {
            recordId: case1.record.id,
            transitionKey: 'discharge',
            actorId: feeEarnerId,
            comment: 'Concurrent discharge',
            validateAndCompute: async (locked) => ({
              nextStatus: 'discharged',
              setsDecidedAt: true,
              mergedFieldValues: {
                ...locked.fieldValues,
                dischargeEvidenceRefs: [case1.evidenceRef],
              },
            }),
          });
        }
        return origUpdateInTx.call(this, tx, ctx, params);
      });

    try {
      await asActor(
        partnerId,
        () =>
          updateRegisterRecordDetailsService(
            {
              recordId: case1.record.id,
              dueAt: '2027-02-01T17:00:00.000Z',
            },
            partnerId,
          ),
        { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
      );
    } finally {
      spy1.mockRestore();
    }
    expect(dischargedMidFlight1).toBe(true);
    const after1 = await regRepo.getRegisterRecordById(ctxAPartner, case1.record.id, {
      viewerId: partnerId,
      hasRestrictedMatterAccess: true,
    });
    expect(after1?.status).toBe('discharged');

    // Case 2: WITH expectedRowVersion (discharge commits in its own TX before edit TX locks row)
    const case2 = await makeOverdueAndEvidence('with-version');
    const origWithTx = TenantRegisterRepository.prototype.withTenantTransaction;
    let dischargedMidFlight2 = false;
    const spy2 = vi
      .spyOn(TenantRegisterRepository.prototype, 'withTenantTransaction')
      .mockImplementation(async function <T>(
        this: TenantRegisterRepository,
        ctx: TenantContext,
        fn: Parameters<TenantRegisterRepository['withTenantTransaction']>[1],
      ): Promise<T> {
        if (!dischargedMidFlight2) {
          dischargedMidFlight2 = true;
          await origWithTx.call(this, ctx, async (dischargeTx) => {
            await regRepo.lockAndExecuteTransitionInTx(dischargeTx, ctx, {
              recordId: case2.record.id,
              transitionKey: 'discharge',
              actorId: feeEarnerId,
              comment: 'Concurrent discharge',
              validateAndCompute: async (locked) => ({
                nextStatus: 'discharged',
                setsDecidedAt: true,
                mergedFieldValues: {
                  ...locked.fieldValues,
                  dischargeEvidenceRefs: [case2.evidenceRef],
                },
              }),
            });
          });
        }
        return origWithTx.call(this, ctx, fn) as Promise<T>;
      });

    let res2;
    try {
      res2 = await asActor(
        partnerId,
        () =>
          updateRegisterRecordDetailsService(
            {
              recordId: case2.record.id,
              expectedRowVersion: case2.record.rowVersion,
              dueAt: '2027-02-01T17:00:00.000Z',
            },
            partnerId,
          ),
        { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
      );
    } finally {
      spy2.mockRestore();
    }
    expect(dischargedMidFlight2).toBe(true);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.code).toBe(REGISTER_DOMAIN_ERROR_CODES.CONCURRENCY_CONFLICT);
    }
    const after2 = await regRepo.getRegisterRecordById(ctxAPartner, case2.record.id, {
      viewerId: partnerId,
      hasRestrictedMatterAccess: true,
    });
    expect(after2?.status).toBe('discharged');
  });

  it('R1095: refuses modifying dischargeEvidenceRefs on edit, non-discharge transition, and create, while allowing unchanged payload on edit', async () => {
    const fakeRef = {
      blobKey: 'tenant-not-a-law-firm-test/evidence/never-uploaded.pdf',
      sha256: 'b'.repeat(64),
      contentType: 'application/pdf',
      sizeBytes: 12,
      scanStatus: 'clean' as const,
    };

    // 1. Create with dischargeEvidenceRefs MUST be refused
    const createWithRefs = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'R1095 Create with forged evidence',
          fieldValues: {
            recipientName: 'R1095 Bank',
            undertakingTerms: 'Hold title deeds.',
            givenByPersonId: partnerId,
            dischargeEvidenceRefs: [fakeRef],
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(createWithRefs.ok).toBe(false);
    if (!createWithRefs.ok) {
      expect(createWithRefs.code).toBe(REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD);
    }

    // Create a clean undertaking
    const created = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'R1095 Legit Undertaking',
          fieldValues: {
            recipientName: 'R1095 Bank',
            undertakingTerms: 'Hold title deeds.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    if (!created.ok) throw new Error(`Create failed: ${created.message}`);

    // 2. Non-discharge transition ('vary') with dischargeEvidenceRefs MUST be refused
    const varyWithRefs = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: created.record.id,
          transitionKey: 'vary',
          comment: 'Attempt injecting evidence on vary',
          fieldUpdates: {
            dischargeEvidenceRefs: [fakeRef],
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(varyWithRefs.ok).toBe(false);
    if (!varyWithRefs.ok) {
      expect(varyWithRefs.code).toBe(REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD);
    }

    // Upload real evidence and discharge
    const upload1 = await asActor(
      partnerId,
      () =>
        uploadEvidenceArtifactRecord(
          {
            subjectType: 'register',
            subjectId: created.record.id,
            purpose: 'undertaking_discharge',
            fileName: 'real-release.pdf',
            contentType: 'application/pdf',
            bytes: VALID_PDF_BYTES,
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    if (!upload1.ok) throw new Error(`Upload failed: ${upload1.message}`);

    const discharged = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: created.record.id,
          transitionKey: 'discharge',
          expectedRowVersion: created.record.rowVersion,
          fieldUpdates: { dischargeEvidenceRefs: [upload1.evidenceRef] },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(discharged.ok).toBe(true);
    if (!discharged.ok) throw new Error(`Discharge failed: ${discharged.message}`);

    // 3. Emptying, replacing, and adding via edit MUST all be refused
    const editEmpty = await asActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService(
          {
            recordId: discharged.record.id,
            expectedRowVersion: discharged.record.rowVersion,
            fieldValues: { dischargeEvidenceRefs: [] },
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(editEmpty.ok).toBe(false);
    if (!editEmpty.ok) {
      expect(editEmpty.code).toBe(REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD);
    }

    const editReplace = await asActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService(
          {
            recordId: discharged.record.id,
            expectedRowVersion: discharged.record.rowVersion,
            fieldValues: { dischargeEvidenceRefs: [fakeRef] },
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(editReplace.ok).toBe(false);
    if (!editReplace.ok) {
      expect(editReplace.code).toBe(REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD);
    }

    const editAdd = await asActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService(
          {
            recordId: discharged.record.id,
            expectedRowVersion: discharged.record.rowVersion,
            fieldValues: { dischargeEvidenceRefs: [upload1.evidenceRef, fakeRef] },
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(editAdd.ok).toBe(false);
    if (!editAdd.ok) {
      expect(editAdd.code).toBe(REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD);
    }

    // 4. Sending the EXACT same dischargeEvidenceRefs back on edit MUST succeed
    const editUnchanged = await asActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService(
          {
            recordId: discharged.record.id,
            expectedRowVersion: discharged.record.rowVersion,
            title: 'R1095 Legit Undertaking (updated title)',
            fieldValues: {
              ...discharged.record.fieldValues,
              dischargeEvidenceRefs: [upload1.evidenceRef],
            },
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(editUnchanged.ok, editUnchanged.ok ? '' : editUnchanged.message).toBe(true);
  });
});
