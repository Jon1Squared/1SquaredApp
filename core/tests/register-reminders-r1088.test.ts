import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TenantRegisterRepository,
  TenantTaskWorkflowRepository,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import {
  createRegisterRecordService,
  executeRegisterRemindersForTenant,
  resetAllDemoData,
  updateRegisterRecordDetailsService,
} from '@/server/services';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';

function makeVerifiedTenantCtx(
  tenantId: string,
  actorId: string,
  roles: readonly string[],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Test Actor ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-r1088-${tenantId}-${actorId}`,
  });
}

async function runAsActor<R>(
  actorId: string,
  fn: () => Promise<R>,
  options?: { tenantId?: string; mfaVerified?: boolean; roles?: readonly string[] },
): Promise<R> {
  setTestActorSession(actorId, options);
  try {
    return await runAsTestActor(actorId, fn, options);
  } finally {
    setTestActorSession(null);
  }
}

function addDaysYmd(baseIsoDate: string, days: number): string {
  const ms = Date.parse(`${baseIsoDate}T12:00:00.000Z`) + days * 86_400_000;
  return new Date(ms).toISOString();
}

describe('R1088: register reminder PK conflict on due-date change', () => {
  const tenantA = 'not-a-law-firm';
  const tenantB = 'pembroke-vaughan';
  const partnerId = 'P-000004';
  const feeEarnerId = 'P-000005';
  const systemJobActor = 'system:register-reminders';

  const ctxAJob = makeVerifiedTenantCtx(tenantA, systemJobActor, ['register:run_reminders']);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
    await resetAllDemoData(partnerId, testDataResetContext());
  });

  afterEach(() => {
    vi.useRealTimers();
    setTestActorSession(null);
  });

  it('re-acquires the 7-day stage after moving due_at forward for undertakings and another register type without halting later records', async () => {
    const dueDec08 = addDaysYmd('2026-12-01', 7); // 2026-12-08 (7 days remaining on 2026-12-01)
    const dueDec11 = addDaysYmd('2026-12-01', 10); // 2026-12-11 (7 days remaining on 2026-12-04)

    // Record 1: undertaking hitting 7-day stage on 2026-12-01, then moved to 2026-12-11
    const u1Res = await runAsActor(
      feeEarnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'R1088 undertaking primary',
          dueAt: dueDec08,
          fieldValues: {
            recipientName: 'Example Recipient LLP',
            undertakingTerms: 'Hold completion funds pending release.',
            givenByPersonId: feeEarnerId,
          },
        }),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    expect(u1Res.ok).toBe(true);
    if (!u1Res.ok) throw new Error('Expected undertaking1 create ok');
    const undertaking1 = u1Res.record;

    // Record 2: non-undertaking register record (complaint) hitting 7-day stage on 2026-12-01, then moved to 2026-12-11
    const c1Res = await runAsActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'complaint',
          title: 'R1088 complaint primary',
          dueAt: dueDec08,
          fieldValues: {
            complainantName: 'Invented Complainant',
            complaintSummary: 'Delayed acknowledgement letter.',
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'risk_compliance'] },
    );
    expect(c1Res.ok).toBe(true);
    if (!c1Res.ok) throw new Error('Expected complaint1 create ok');
    const complaint1 = c1Res.record;

    // Run 1 (2026-12-01): both records hit their 7-day stage and get reminded
    const run1 = await executeRegisterRemindersForTenant(ctxAJob, {
      triggerSource: 'manual',
      triggeredById: systemJobActor,
      defaultRunHourLocal: 8,
    });
    expect(run1.outcome).toBe('executed');
    if (run1.outcome === 'executed') {
      expect(run1.result.summary.remindersDispatched).toBeGreaterThanOrEqual(2);
    }

    // Move dueAt forward by 3 days on both records so the 7-day stage comes round again on 2026-12-04
    const upd1 = await runAsActor(
      feeEarnerId,
      () =>
        updateRegisterRecordDetailsService({
          recordId: undertaking1.id,
          dueAt: dueDec11,
        }),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    expect(upd1.ok).toBe(true);

    const upd2 = await runAsActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService({
          recordId: complaint1.id,
          dueAt: dueDec11,
        }),
      { tenantId: tenantA, roles: ['partner', 'risk_compliance'] },
    );
    expect(upd2.ok).toBe(true);

    // Create a second undertaking sharing the same 2026-12-11 due date (evaluated later in the same run)
    const u2Res = await runAsActor(
      feeEarnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'R1088 undertaking later sibling',
          dueAt: dueDec11,
          fieldValues: {
            recipientName: 'Second Recipient LLP',
            undertakingTerms: 'Confirm discharge within 7 days.',
            givenByPersonId: feeEarnerId,
          },
        }),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    expect(u2Res.ok).toBe(true);
    if (!u2Res.ok) throw new Error('Expected undertaking2 create ok');
    const undertaking2 = u2Res.record;

    // Advance 3 days to 2026-12-04: all three records now hit 7-day stage (due 2026-12-11)
    vi.setSystemTime(new Date('2026-12-04T10:00:00.000Z'));

    const run2 = await executeRegisterRemindersForTenant(ctxAJob, {
      triggerSource: 'manual',
      triggeredById: systemJobActor,
      defaultRunHourLocal: 8,
    });
    expect(run2.outcome).toBe('executed');

    const taskRepo = new TenantTaskWorkflowRepository();
    const feNotifications = await taskRepo.listNotificationsForUser(ctxAJob, feeEarnerId);
    const partnerNotifications = await taskRepo.listNotificationsForUser(ctxAJob, partnerId);

    const run2Undertaking1 = feNotifications.filter(
      (n) =>
        n.kind === 'register_reminder' &&
        n.recordId === undertaking1.id &&
        n.createdAt.startsWith('2026-12-04'),
    );
    const run2Undertaking2 = feNotifications.filter(
      (n) =>
        n.kind === 'register_reminder' &&
        n.recordId === undertaking2.id &&
        n.createdAt.startsWith('2026-12-04'),
    );
    const run2Complaint1 = partnerNotifications.filter(
      (n) =>
        n.kind === 'register_reminder' &&
        n.recordId === complaint1.id &&
        n.createdAt.startsWith('2026-12-04'),
    );

    expect(run2Undertaking1).toHaveLength(1);
    expect(run2Complaint1).toHaveLength(1);
    expect(run2Undertaking2).toHaveLength(1);

    // Re-running on the same date with the same dueAt must be idempotent ("not acquired")
    const run3 = await executeRegisterRemindersForTenant(ctxAJob, {
      triggerSource: 'manual',
      triggeredById: systemJobActor,
      defaultRunHourLocal: 8,
    });
    expect(run3.outcome).toBe('executed');
    if (run3.outcome === 'executed') {
      expect(run3.result.summary.remindersDispatched).toBe(0);
      expect(run3.result.summary.skippedAlreadyNotified).toBeGreaterThanOrEqual(3);
    }

    // Two-tenant isolation with forged tenant claim pattern
    const regRepo = new TenantRegisterRepository();
    const forgedCtxB: TenantContext = { ...ctxAJob, tenantId: tenantB };
    const statesA = await regRepo.listReminderStatesForTenant(ctxAJob);
    expect(statesA.some((s) => s.registerRecordId === undertaking1.id)).toBe(true);
    await expect(regRepo.listReminderStatesForTenant(forgedCtxB)).rejects.toThrow();
  });

  it('isolates a single failing record, logs zero PII, reports failedRecords, and continues reminding later records', async () => {
    const dueDec08 = addDaysYmd('2026-12-01', 7);

    const firstRes = await runAsActor(
      feeEarnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'R1088 confidential failing title',
          dueAt: dueDec08,
          fieldValues: {
            recipientName: 'Secret Recipient Name',
            undertakingTerms: 'Private undertaking terms.',
            givenByPersonId: feeEarnerId,
          },
        }),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    expect(firstRes.ok).toBe(true);
    if (!firstRes.ok) throw new Error('Expected first create ok');

    const secondRes = await runAsActor(
      feeEarnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'R1088 healthy later record',
          dueAt: dueDec08,
          fieldValues: {
            recipientName: 'Second Recipient LLP',
            undertakingTerms: 'Normal undertaking terms.',
            givenByPersonId: feeEarnerId,
          },
        }),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    expect(secondRes.ok).toBe(true);
    if (!secondRes.ok) throw new Error('Expected second create ok');

    const origAcquire = TenantRegisterRepository.prototype.tryAcquireReminderDispatchInTx;
    const errorLogs: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
      errorLogs.push(String(msg));
    });
    const acquireSpy = vi
      .spyOn(TenantRegisterRepository.prototype, 'tryAcquireReminderDispatchInTx')
      .mockImplementation(async (tx, ctx, params) => {
        if (params.registerRecordId === firstRes.record.id) {
          const err = new Error('Simulated DB error') as Error & { sqlState?: string };
          err.sqlState = '40001';
          throw err;
        }
        return origAcquire.call(TenantRegisterRepository.prototype, tx, ctx, params);
      });

    try {
      const outcome = await executeRegisterRemindersForTenant(ctxAJob, {
        triggerSource: 'manual',
        triggeredById: systemJobActor,
        defaultRunHourLocal: 8,
      });
      expect(outcome.outcome).toBe('executed');
      if (outcome.outcome === 'executed') {
        expect(outcome.result.summary.failedRecords).toBe(1);
        // secondRes is dispatched (plus seeded UND-000001 reviewAt catch-up, unaffected by R1089)
        expect(outcome.result.summary.remindersDispatched).toBeGreaterThanOrEqual(1);
      }

      const taskRepo = new TenantTaskWorkflowRepository();
      const feNotifs = await taskRepo.listNotificationsForUser(ctxAJob, feeEarnerId);
      expect(
        feNotifs.some(
          (n) => n.kind === 'register_reminder' && n.recordId === secondRes.record.id,
        ),
      ).toBe(true);
      expect(
        feNotifs.some(
          (n) => n.kind === 'register_reminder' && n.recordId === firstRes.record.id,
        ),
      ).toBe(false);

      expect(errorLogs.length).toBeGreaterThanOrEqual(1);
      const joinedLogs = errorLogs.join('\n');
      expect(joinedLogs).toContain('register_reminders.record_failed');
      expect(joinedLogs).toContain('SQLSTATE_40001');
      expect(joinedLogs).not.toContain('R1088 confidential failing title');
      expect(joinedLogs).not.toContain('Secret Recipient Name');
      expect(joinedLogs).not.toContain('Private undertaking terms.');
    } finally {
      acquireSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
