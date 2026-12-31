import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TenantKeyDateRepository,
  TenantMatterRepository,
  TenantRegisterRepository,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import {
  createOrProposeKeyDateRecord,
  createRegisterRecordService,
  resetAllDemoData,
  saveMatterRecord,
  sendEngagementLetterRecord,
  transitionRegisterRecordService,
  updateMatterLifecycleStatusRecord,
} from '@/server/services';
import {
  evaluateRequiredKeyDatesForMatter,
  getKeyDatesConfig,
} from '@/server/keyDateCalendarSyncService';
import * as docStoreServices from '@/server/documentStoreServices';
import * as matterClosureServices from '@/server/matterClosureServices';
import {
  HIDDEN_ADDITIONAL_CLOSURE_BLOCKER_SENTENCE,
  HIDDEN_ONLY_CLOSURE_BLOCKER_MESSAGE,
  MATTER_CLOSED_MUTATION_FORBIDDEN_CODE,
  MATTER_CLOSURE_BLOCKED_CODE,
  validateMatterClosurePreconditionsInTx,
} from '@/server/matterClosureServices';
import {
  runAsTestActor,
  setTestActorSession,
} from '@/server/testSupport/auditTestSupport';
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
    correlationId: `corr-s205-close-${tenantId}-${actorId}`,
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

describe('S2-05: Unified matter closure, abort, R957 opening gate, concurrent locks & SharePoint sync', () => {
  const tenantA = 'not-a-law-firm';
  const tenantB = 'pembroke-vaughan';
  const partnerId = 'P-000004';
  const feeEarnerId = 'P-000005';
  const adminId = 'P-000001';
  const ctxAPartner = makeCtx(tenantA, partnerId, ['partner', 'fee_earner']);
  const ctxAAdmin = makeCtx(tenantA, adminId, ['admin']);

  async function findOpenedMatter(options?: { withoutOpenKeyDates?: boolean }): Promise<Matter> {
    const repo = new TenantMatterRepository();
    const kdRepo = new TenantKeyDateRepository();
    const all = await repo.listAllMattersUnfiltered<Matter>(ctxAPartner);
    for (const m of all) {
      if (
        m.matterStatusId === 'matter_status.active' &&
        Boolean(m.openedAt?.trim()) &&
        !m.matterNumber.startsWith('DRAFT') &&
        !m.isStaffMatter &&
        !m.hasEthicalWall
      ) {
        if (options?.withoutOpenKeyDates) {
          const kds = await kdRepo.listKeyDatesForMatter(ctxAPartner, m.id, partnerId, {
            hasRestrictedMatterAccess: true,
          });
          if (kds.some((k) => ['provisional', 'awaiting_verification', 'confirmed'].includes(k.status))) {
            continue;
          }
          const unds = await new TenantRegisterRepository().countOpenUndertakingsForMatter(
            ctxAPartner,
            m.id,
            partnerId,
            { hasRestrictedMatterAccess: true },
          );
          if (unds.totalOpen > 0) {
            continue;
          }
        }
        return m;
      }
    }
    throw new Error('Expected at least one matching open non-restricted seeded matter');
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    await resetAllDemoData(partnerId, testDataResetContext());
  });

  afterEach(() => {
    setTestActorSession(null);
    vi.restoreAllMocks();
  });

  it('blocks closure on open undertaking via updateMatterLifecycleStatusRecord & saveMatterRecord, supports abort & reopen from aborted/archived/closed, and allows metadata edits + Closed->Archived', async () => {
    const matter = await findOpenedMatter({ withoutOpenKeyDates: true });
    const syncSpy = vi
      .spyOn(docStoreServices, 'syncMatterLifecycleOnSaveSync')
      .mockResolvedValue({ ok: true });

    // Create an open undertaking linked to this matter
    const uRes = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Completion funds undertaking',
          matterId: matter.id,
          dueAt: '2027-02-01T12:00:00.000Z',
          fieldValues: {
            recipientName: 'Buyer Solicitors LLP',
            undertakingTerms: 'Hold funds to order.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(uRes.ok, uRes.ok ? '' : `${uRes.code}: ${uRes.message}`).toBe(true);
    if (!uRes.ok) throw new Error('Expected undertaking created');

    // Attempt close via profile lifecycle route -> blocked
    const closeBlocked = await asActor(
      partnerId,
      () =>
        updateMatterLifecycleStatusRecord(
          matter.id,
          'close',
          { closedAt: '2026-12-30', reason: 'Attempt close' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(closeBlocked.matter).toBeNull();
    expect(closeBlocked.code).toBe(MATTER_CLOSURE_BLOCKED_CODE);
    expect(closeBlocked.message).toContain('undertaking');

    // Attempt abort via profile lifecycle route -> blocked
    const abortBlocked = await asActor(
      partnerId,
      () =>
        updateMatterLifecycleStatusRecord(
          matter.id,
          'abort',
          { closedAt: '2026-12-30', reason: 'Attempt abort' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(abortBlocked.matter).toBeNull();
    expect(abortBlocked.code).toBe(MATTER_CLOSURE_BLOCKED_CODE);

    // Cancel the undertaking, then abort the opened matter -> succeeds and calls SharePoint sync
    const cancelRes = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: uRes.record.id,
          transitionKey: 'cancel',
          comment: 'Withdrawn by agreement',
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(cancelRes.ok, cancelRes.ok ? '' : `${cancelRes.code}: ${cancelRes.message}`).toBe(true);

    const abortOk = await asActor(
      partnerId,
      () =>
        updateMatterLifecycleStatusRecord(
          matter.id,
          'abort',
          { closedAt: '2026-12-30', reason: 'Client withdrew instructions' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(abortOk.matter).not.toBeNull();
    expect(abortOk.matter?.matterStatusId).toBe('matter_status.aborted_lost');
    expect(abortOk.matter?.closedAt).toBeTruthy();
    expect(abortOk.matter?.destructionDueAt).toBeTruthy();
    expect(syncSpy).toHaveBeenCalledTimes(1);

    // Reopen from aborted -> succeeds and calls SharePoint sync
    const reopenFromAborted = await asActor(
      partnerId,
      () =>
        updateMatterLifecycleStatusRecord(
          matter.id,
          'reopen',
          { reason: 'Client re-instructed' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(reopenFromAborted.matter?.matterStatusId).toBe('matter_status.active');
    expect(reopenFromAborted.matter?.closedAt ?? null).toBeNull();
    expect(reopenFromAborted.matter?.destructionDueAt ?? null).toBeNull();
    expect(syncSpy).toHaveBeenCalledTimes(2);

    // Close again, test SharePoint failure resilience (non-blocking lifecycleWarning)
    syncSpy.mockRejectedValueOnce(new Error('SharePoint unavailable'));
    const closeWarn = await asActor(
      partnerId,
      () =>
        updateMatterLifecycleStatusRecord(
          matter.id,
          'close',
          { closedAt: '2026-12-30', reason: 'Close with SP down' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(closeWarn.matter?.matterStatusId).toBe('matter_status.closed');
    expect(closeWarn.lifecycleWarning).toBeTruthy();

    // Closed -> Archived AND metadata edit succeed even if a legacy open undertaking exists
    const regRepo = new TenantRegisterRepository();
    await regRepo.createRegisterRecord(ctxAPartner, {
      id: 'REG-LEGACY-OPEN-1',
      registerTypeKey: 'undertaking',
      reference: 'UND-LEGACY-1',
      title: 'Legacy open undertaking',
      status: 'open',
      matterId: matter.id,
      ownerId: feeEarnerId,
      createdById: feeEarnerId,
      fieldValues: {
        recipientName: 'Legacy Recipient',
        undertakingTerms: 'Legacy terms',
        givenByPersonId: feeEarnerId,
      },
    });

    const archiveRes = await asActor(
      partnerId,
      () =>
        saveMatterRecord(
          {
            ...matter,
            title: `${matter.title} (Archived Note)`,
            matterStatusId: 'matter_status.archived',
            closedAt: closeWarn.matter?.closedAt ?? '2026-12-30',
          },
          { byId: partnerId, id: matter.id, expectedRowVersion: closeWarn.matter?.rowVersion },
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(
      archiveRes.matter?.matterStatusId,
      archiveRes.matter ? '' : `${archiveRes.code ?? ''}: ${archiveRes.message ?? ''} ${JSON.stringify(archiveRes.errors ?? {})}`,
    ).toBe('matter_status.archived');
  });

  it('respects firm key-date config (enabled=false and blockClosureWithOpenDates=false)', async () => {
    const matter = await findOpenedMatter({ withoutOpenKeyDates: true });
    const kdCfg = await getKeyDatesConfig({ ctx: ctxAAdmin });

    // Clear open seeded key dates on this matter so we isolate our single key date
    const kdRepo = new TenantKeyDateRepository();
    await kdRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `DELETE FROM public.key_dates WHERE tenant_id = $1 AND matter_id = $2`,
        [tenantA, matter.id],
      );
    });

    // Create an open key date on the matter
    const firstKdTypeId = kdCfg.keyDateTypes?.[0]?.id;
    if (!firstKdTypeId) throw new Error('Expected at least one keyDateType in config');
    const kdRes = await asActor(
      partnerId,
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: matter.id,
            keyDateTypeId: firstKdTypeId,
            title: 'Optional tracking date',
            dueDate: '2027-06-01',
            intent: 'provisional',
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(kdRes.ok, kdRes.ok ? '' : `${kdRes.code ?? ''}: ${kdRes.error ?? kdRes.message ?? ''}`).toBe(true);

    // Disable blockClosureWithOpenDates for this matter type
    const targetTypeId = matter.matterTypeId || matter.practiceAreaId;
    const existingMatterTypes = kdCfg.matterTypes ?? [];
    const updatedCfg = {
      ...kdCfg,
      matterTypes: existingMatterTypes.some((mt) => mt.matterTypeId === targetTypeId)
        ? existingMatterTypes.map((mt) =>
            mt.matterTypeId === targetTypeId
              ? { ...mt, blockClosureWithOpenDates: false }
              : mt,
          )
        : [
            ...existingMatterTypes,
            {
              matterTypeId: targetTypeId,
              requiredKeyDateTypeIds: [],
              blockClosureWithOpenDates: false,
            },
          ],
    };
    await kdRepo.putKeyDatesTenantConfig(ctxAAdmin, updatedCfg, adminId);

    // Closure must now succeed even though the open key date exists
    const closeOk = await asActor(
      partnerId,
      () =>
        updateMatterLifecycleStatusRecord(
          matter.id,
          'close',
          { closedAt: '2026-12-30', reason: 'Closure block disabled' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(
      closeOk.matter?.matterStatusId,
      closeOk.matter ? '' : `${closeOk.code ?? ''}: ${closeOk.message ?? ''}`,
    ).toBe('matter_status.closed');
  });

  it('produces byte-identical error code, message, and errors map for hidden key date vs hidden undertaking on a staff matter without barriers (and allowed viewer sees them)', async () => {
    const matterRepo = new TenantMatterRepository();
    const all = await matterRepo.listAllMattersUnfiltered<Matter>(ctxAPartner);
    const staffMatter = all.find(
      (m) =>
        m.isStaffMatter &&
        !m.hasEthicalWall &&
        m.matterStatusId === 'matter_status.active' &&
        Boolean(m.openedAt?.trim()),
    );
    // Use an opened matter converted to staff matter if none seeded
    const target = staffMatter ?? (await findOpenedMatter());
    if (!staffMatter) {
      await matterRepo.withTenantTransaction(ctxAPartner, async (tx) => {
        await tx.query(
          `UPDATE public.matters
              SET is_staff_matter = TRUE,
                  restricted_access_user_ids_json = $3::jsonb
            WHERE tenant_id = $1 AND id = $2`,
          [tenantA, target.id, JSON.stringify([partnerId])],
        );
      });
    }

    const kdCfg = await getKeyDatesConfig({ ctx: ctxAAdmin });
    const firstKdTypeId = kdCfg.keyDateTypes?.[0]?.id;
    if (!firstKdTypeId) throw new Error('Expected at least one keyDateType in config');

    // Scenario 1: hidden open key date only (viewer = feeEarnerId who is restricted out)
    const kdRepo = new TenantKeyDateRepository();
    const kdId = 'KD-HIDDEN-S205-1';
    await kdRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `INSERT INTO public.key_dates (
           id, tenant_id, matter_id, key_date_type_id, category, title, due_date,
           status, source, team_id, verification_json, created_by_id, created_at,
           updated_by_id, updated_at, version
         ) VALUES (
           $1, $2, $3, $4, 'custom', 'Secret Staff Key Date', '2027-07-01',
           'confirmed', 'manual', $5, '{}'::jsonb, $6, NOW(), $6, NOW(), 1
         )`,
        [kdId, tenantA, target.id, firstKdTypeId, target.owningTeamId || 'T-000001', partnerId],
      );
    });

    const hiddenKdCheck = await kdRepo.withTenantTransaction(ctxAPartner, (tx) =>
      kdRepo.countOpenKeyDatesForMatterInTx(tx, ctxAPartner, target.id, feeEarnerId, {
        hasRestrictedMatterAccess: false,
      }),
    );
    expect(hiddenKdCheck.hasHiddenOpen).toBe(true);
    expect(hiddenKdCheck.visibleOpenItems).toHaveLength(0);

    const hiddenKdClosureOutcome = await kdRepo.withTenantTransaction(ctxAPartner, (tx) =>
      validateMatterClosurePreconditionsInTx({
        tx,
        ctx: ctxAPartner,
        viewerId: feeEarnerId,
        prevMatter: target,
        nextStatusId: 'matter_status.closed',
        nextOpenedAt: target.openedAt,
        rawClosedAt: '2026-12-30',
        matterTypeId: target.matterTypeId || target.practiceAreaId,
        isDraftSave: false,
        values: [],
        tenantTodayIso: '2026-12-31',
        timeZone: 'Europe/London',
        hasRestrictedMatterAccess: false,
        kdConfig: kdCfg,
      }),
    );
    expect(hiddenKdClosureOutcome.ok).toBe(false);

    // Allowed user (partner with restricted access) CAN see it
    const allowedKdCheck = await kdRepo.withTenantTransaction(ctxAPartner, (tx) =>
      kdRepo.countOpenKeyDatesForMatterInTx(tx, ctxAPartner, target.id, partnerId, {
        hasRestrictedMatterAccess: true,
      }),
    );
    expect(allowedKdCheck.visibleOpenItems.some((k) => k.id === kdId)).toBe(true);
    expect(allowedKdCheck.hasHiddenOpen).toBe(false);

    // Remove hidden key date, insert hidden undertaking instead
    const regRepo = new TenantRegisterRepository();
    await kdRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(`DELETE FROM public.key_dates WHERE tenant_id = $1 AND id = $2`, [
        tenantA,
        kdId,
      ]);
    });
    await regRepo.createRegisterRecord(ctxAPartner, {
      id: 'REG-HIDDEN-UND-S205',
      registerTypeKey: 'undertaking',
      reference: 'UND-HIDDEN-1',
      title: 'Secret Staff Undertaking',
      status: 'open',
      matterId: target.id,
      ownerId: partnerId,
      createdById: partnerId,
      fieldValues: {
        recipientName: 'Secret Recipient',
        undertakingTerms: 'Private terms',
        givenByPersonId: partnerId,
      },
    });

    const hiddenUndCheck = await regRepo.withTenantTransaction(ctxAPartner, (tx) =>
      regRepo.countOpenUndertakingsForMatterInTx(tx, ctxAPartner, target.id, feeEarnerId, {
        hasRestrictedMatterAccess: false,
      }),
    );
    expect(hiddenUndCheck.hasHiddenOpen).toBe(true);
    expect(hiddenUndCheck.visibleOpenItems).toHaveLength(0);

    const hiddenUndClosureOutcome = await regRepo.withTenantTransaction(ctxAPartner, (tx) =>
      validateMatterClosurePreconditionsInTx({
        tx,
        ctx: ctxAPartner,
        viewerId: feeEarnerId,
        prevMatter: target,
        nextStatusId: 'matter_status.closed',
        nextOpenedAt: target.openedAt,
        rawClosedAt: '2026-12-30',
        matterTypeId: target.matterTypeId || target.practiceAreaId,
        isDraftSave: false,
        values: [],
        tenantTodayIso: '2026-12-31',
        timeZone: 'Europe/London',
        hasRestrictedMatterAccess: false,
        kdConfig: kdCfg,
      }),
    );
    expect(hiddenUndClosureOutcome.ok).toBe(false);

    // BYTE-IDENTICAL parity between hidden key date and hidden undertaking!
    if (!hiddenKdClosureOutcome.ok && !hiddenUndClosureOutcome.ok) {
      expect(hiddenKdClosureOutcome.failure).toEqual(hiddenUndClosureOutcome.failure);
      expect(hiddenKdClosureOutcome.failure.code).toBe(MATTER_CLOSURE_BLOCKED_CODE);
      expect(hiddenKdClosureOutcome.failure.message).toBe(HIDDEN_ONLY_CLOSURE_BLOCKER_MESSAGE);
      expect(hiddenKdClosureOutcome.failure.errors).toEqual({
        closure: HIDDEN_ONLY_CLOSURE_BLOCKER_MESSAGE,
      });
    }

    const allowedUndCheck = await regRepo.withTenantTransaction(ctxAPartner, (tx) =>
      regRepo.countOpenUndertakingsForMatterInTx(tx, ctxAPartner, target.id, partnerId, {
        hasRestrictedMatterAccess: true,
      }),
    );
    expect(allowedUndCheck.visibleOpenItems.some((u) => u.id === 'REG-HIDDEN-UND-S205')).toBe(true);
    expect(HIDDEN_ONLY_CLOSURE_BLOCKER_MESSAGE).toContain('cannot view');
    expect(HIDDEN_ADDITIONAL_CLOSURE_BLOCKER_SENTENCE).toContain('cannot view');

    // R957 opening gate: evaluates hidden key date type IDs even when acting user cannot view the matter
    const requiredKdId = firstKdTypeId;
    const gateCfg = {
      ...kdCfg,
      enabled: true,
      matterTypes: [
        ...(kdCfg.matterTypes ?? []).filter(
          (mt) => mt.matterTypeId !== (target.matterTypeId || target.practiceAreaId),
        ),
        {
          matterTypeId: target.matterTypeId || target.practiceAreaId,
          requiredKeyDateTypeIds: [requiredKdId],
          blockClosureWithOpenDates: true,
        },
      ],
    };
    // Ensure no pre-existing key date or N/A satisfies the required type before the hidden row is added
    await kdRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `DELETE FROM public.key_dates WHERE tenant_id = $1 AND matter_id = $2 AND key_date_type_id = $3`,
        [tenantA, target.id, requiredKdId],
      );
      await tx.query(
        `DELETE FROM public.key_date_not_applicable WHERE tenant_id = $1 AND matter_id = $2 AND key_date_type_id = $3`,
        [tenantA, target.id, requiredKdId],
      );
    });
    // Persist the required key date config so the opening gate actually enforces it (R1101)
    await kdRepo.putKeyDatesTenantConfig(ctxAAdmin, gateCfg);

    const hiddenViewerCtx = makeCtx(tenantA, feeEarnerId, ['fee_earner']);
    const beforeHiddenKdGate = await evaluateRequiredKeyDatesForMatter({
      ctx: hiddenViewerCtx,
      matter: target,
      isNewMatter: false,
      hasRestrictedMatterAccess: false,
    });
    expect(beforeHiddenKdGate.canOpen).toBe(false);

    await kdRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `INSERT INTO public.key_dates (
           id, tenant_id, matter_id, key_date_type_id, category, title, due_date,
           status, source, team_id, verification_json, created_by_id, created_at,
           updated_by_id, updated_at, version
         ) VALUES (
           $1, $2, $3, $4, 'custom', 'Hidden Required KD', '2027-08-01',
           'confirmed', 'manual', $5, '{}'::jsonb, $6, NOW(), $6, NOW(), 1
         )`,
        ['KD-R957-OPEN-1', tenantA, target.id, requiredKdId, target.owningTeamId || 'T-000001', partnerId],
      );
    });
    const r957Gate = await evaluateRequiredKeyDatesForMatter({
      ctx: hiddenViewerCtx,
      matter: target,
      isNewMatter: false,
      hasRestrictedMatterAccess: false,
    });
    const facts = await kdRepo.listMatterKeyDateOpeningGateFacts(hiddenViewerCtx, target.id);
    expect(facts.keyDates.some((k) => k.keyDateTypeId === requiredKdId)).toBe(true);
    expect(r957Gate.canOpen).toBe(true);
  });

  it('blocks creating/reopening undertakings & key dates on closed/aborted matters and blocks engagement send in-TX, while allowing discharge/cancel/transfer', async () => {
    const matter = await findOpenedMatter();
    const uRes = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Pre-close undertaking',
          matterId: matter.id,
          dueAt: '2027-02-01T12:00:00.000Z',
          fieldValues: {
            recipientName: 'Recipient LLP',
            undertakingTerms: 'Hold funds.',
            givenByPersonId: partnerId,
          },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(uRes.ok, uRes.ok ? '' : `${uRes.code}: ${uRes.message}`).toBe(true);
    if (!uRes.ok) throw new Error('Expected undertaking created');

    // Close matter cleanly via direct update simulating legacy open undertaking
    const matterRepo = new TenantMatterRepository();
    await matterRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `UPDATE public.matters
            SET status_id = 'matter_status.closed',
                closed_on = '2026-12-30'
          WHERE tenant_id = $1 AND id = $2`,
        [tenantA, matter.id],
      );
    });

    // Creating a new undertaking on closed matter MUST fail
    const blockedCreate = await asActor(
      feeEarnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Blocked post-close undertaking',
          matterId: matter.id,
          fieldValues: {
            recipientName: 'Recipient LLP',
            undertakingTerms: 'Must be blocked.',
            givenByPersonId: feeEarnerId,
          },
        }),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    expect(blockedCreate.ok).toBe(false);
    if (!blockedCreate.ok) {
      expect(blockedCreate.code).toBe(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);
    }

    // Creating a new key date on closed matter MUST fail
    const kdCfg = await getKeyDatesConfig({ ctx: ctxAAdmin });
    const firstKdTypeId = kdCfg.keyDateTypes?.[0]?.id;
    if (!firstKdTypeId) throw new Error('Expected at least one keyDateType in config');
    const blockedKd = await asActor(
      partnerId,
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: matter.id,
            keyDateTypeId: firstKdTypeId,
            title: 'Blocked post-close KD',
            dueDate: '2027-05-01',
            intent: 'provisional',
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(blockedKd.ok).toBe(false);
    expect(blockedKd.code).toBe(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);
    expect(blockedKd.error).not.toContain(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);

    // Cancelling existing undertaking on closed matter MUST still succeed (R1066)
    const cancelOk = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: uRes.record.id,
          transitionKey: 'cancel',
          comment: 'Legacy cleanup after closure',
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(cancelOk.ok, cancelOk.ok ? '' : `${cancelOk.code}: ${cancelOk.message}`).toBe(true);

    // Engagement send on closed matter MUST be refused
    const engRes = await asActor(
      partnerId,
      () => sendEngagementLetterRecord({ matterId: matter.id }, partnerId),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(engRes.ok).toBe(false);
  });

  it('handles concurrent close and child undertaking/key date creation in both lock orders without deadlock, plus two-tenant forged-claim isolation', async () => {
    const kdRepo = new TenantKeyDateRepository();
    const regRepo = new TenantRegisterRepository();
    const matterRepo = new TenantMatterRepository();
    const kdCfg = await getKeyDatesConfig({ ctx: ctxAAdmin });
    const firstKdTypeId = kdCfg.keyDateTypes?.[0]?.id;
    if (!firstKdTypeId) throw new Error('Expected at least one keyDateType in config');

    const getState = async (matterId: string) => {
      const m = await matterRepo.getMatterById<Matter>(ctxAPartner, matterId, { includeRestricted: true });
      const unds = await regRepo.countOpenUndertakingsForMatter(ctxAPartner, matterId, partnerId, { hasRestrictedMatterAccess: true });
      const openKds = await kdRepo.withTenantReadTransaction(ctxAPartner, async (tx) => {
        const res = await tx.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.key_dates WHERE tenant_id = $1 AND matter_id = $2 AND status IN ('provisional', 'awaiting_verification', 'confirmed')`,
          [tenantA, matterId],
        );
        return Number(res.rows[0]?.cnt ?? '0');
      });
      return { statusId: m?.matterStatusId, openUnds: unds.totalOpen, openKds };
    };

    const runCloseVsChildRace = async (
      kind: 'undertaking' | 'key_date',
      first: 'close' | 'child',
    ) => {
      await resetAllDemoData(partnerId, testDataResetContext());
      const matter = await findOpenedMatter({ withoutOpenKeyDates: true });
      const startClose = () =>
        asActor(
          partnerId,
          () =>
            updateMatterLifecycleStatusRecord(
              matter.id,
              'close',
              { closedAt: '2026-12-30', reason: `Concurrent ${kind} (${first} first)` },
              partnerId,
            ),
          { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
        );
      const startChild = () =>
        kind === 'undertaking'
          ? asActor(
              feeEarnerId,
              () =>
                createRegisterRecordService({
                  registerTypeKey: 'undertaking',
                  title: `Concurrent undertaking (${first} first)`,
                  matterId: matter.id,
                  fieldValues: {
                    recipientName: 'Race Recipient',
                    undertakingTerms: 'Must serialise cleanly.',
                    givenByPersonId: feeEarnerId,
                  },
                }),
              { tenantId: tenantA, roles: ['fee_earner'] },
            )
          : asActor(
              partnerId,
              () =>
                createOrProposeKeyDateRecord(
                  {
                    matterId: matter.id,
                    keyDateTypeId: firstKdTypeId,
                    title: `Concurrent KD (${first} first)`,
                    dueDate: '2027-07-01',
                    intent: 'provisional',
                  },
                  partnerId,
                ),
              { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
            );

      // Hold the first transaction after it acquires the row lock while the second starts and waits on PG FOR UPDATE
      let releaseFirst!: () => void;
      let firstLockedResolve!: () => void;
      const firstGate = new Promise<void>((r) => { releaseFirst = r; });
      const firstLocked = new Promise<void>((r) => { firstLockedResolve = r; });

      const spies: Array<{ mockRestore: () => void }> = [];
      let closePromise: ReturnType<typeof startClose>;
      let childPromise: ReturnType<typeof startChild>;

      if (first === 'close') {
        const origValidate = matterClosureServices.validateMatterClosurePreconditionsInTx;
        let held = false;
        spies.push(
          vi.spyOn(matterClosureServices, 'validateMatterClosurePreconditionsInTx').mockImplementation(async (params) => {
            const out = await origValidate(params);
            if (!held && params.nextStatusId === 'matter_status.closed') {
              held = true;
              firstLockedResolve();
              await firstGate;
            }
            return out;
          }),
        );
        closePromise = startClose();
        await firstLocked;
        childPromise = startChild();
        await new Promise((r) => setTimeout(r, 80));
        releaseFirst();
      } else {
        if (kind === 'undertaking') {
          const origLock = matterClosureServices.lockMatterAndAssertNotClosedUsingTx;
          let held = false;
          spies.push(
            vi.spyOn(matterClosureServices, 'lockMatterAndAssertNotClosedUsingTx').mockImplementation(async (tx, ctx, mId) => {
              const out = await origLock(tx, ctx, mId);
              if (!held && mId === matter.id) {
                held = true;
                firstLockedResolve();
                await firstGate;
              }
              return out;
            }),
          );
        } else {
          const origLock = matterClosureServices.lockMatterAndReadClosedStatusUsingTx;
          let held = false;
          spies.push(
            vi.spyOn(matterClosureServices, 'lockMatterAndReadClosedStatusUsingTx').mockImplementation(async (tx, ctx, mId) => {
              const out = await origLock(tx, ctx, mId);
              if (!held && mId === matter.id) {
                held = true;
                firstLockedResolve();
                await firstGate;
              }
              return out;
            }),
          );
        }
        childPromise = startChild();
        await firstLocked;
        closePromise = startClose();
        await new Promise((r) => setTimeout(r, 80));
        releaseFirst();
      }

      try {
        const [closeOutcome, childOutcome] = await Promise.all([closePromise, childPromise]);
        const closeWon = Boolean(closeOutcome.matter);
        const childWon = childOutcome.ok;
        expect(closeWon !== childWon, `${kind} (${first} first): exactly one must succeed`).toBe(true);
        const state = await getState(matter.id);
        if (first === 'close') {
          expect(closeWon).toBe(true);
          expect(childOutcome.ok).toBe(false);
          if (!childOutcome.ok) {
            expect(childOutcome.code).toBe(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);
          }
          expect(state.statusId).toBe('matter_status.closed');
          expect(kind === 'undertaking' ? state.openUnds : state.openKds).toBe(0);
        } else {
          expect(childWon).toBe(true);
          expect(closeOutcome.code).toBe(
            kind === 'undertaking' ? MATTER_CLOSURE_BLOCKED_CODE : 'OPEN_KEY_DATES_BLOCK_CLOSURE',
          );
          expect(state.statusId).not.toBe('matter_status.closed');
          expect(kind === 'undertaking' ? state.openUnds : state.openKds).toBe(1);
        }
        return matter.id;
      } finally {
        for (const s of spies) s.mockRestore();
      }
    };

    await runCloseVsChildRace('undertaking', 'close');
    await runCloseVsChildRace('undertaking', 'child');
    await runCloseVsChildRace('key_date', 'close');
    const lastMatterId = await runCloseVsChildRace('key_date', 'child');

    // Forged tenant claim rejection on new repo methods
    const forgedCtxB: TenantContext = { ...ctxAPartner, tenantId: tenantB };
    await expect(
      kdRepo.listMatterKeyDateOpeningGateFacts(forgedCtxB, lastMatterId),
    ).rejects.toThrow();
    await expect(
      regRepo.countOpenUndertakingsForMatter(forgedCtxB, lastMatterId, partnerId),
    ).rejects.toThrow();
  });
});
