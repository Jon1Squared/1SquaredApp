import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  REGISTER_DOMAIN_ERROR_CODES,
  TenantMigrationRunner,
  TenantRegisterRepository,
  TenantTaskWorkflowRepository,
  loadAndValidateTenantConfig,
  resolveTenantFromVerifiedToken,
  type TenantConfiguration,
  type TenantContext,
  type TenantRegistry,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantRawBaseConfig,
  getJobRunRepository,
  getKeyDateRepository,
  getOutboxRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import {
  createRegisterRecordService,
  executeRegisterRemindersForTenant,
  resetAllDemoData,
  runScheduledRegisterRemindersJobSweep,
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

  it('R1096: auto-overdue rechecks dueAt and status under lock and writes nothing if extended or discharged after candidate load', async () => {
    const regRepo = new TenantRegisterRepository();
    const taskRepo = new TenantTaskWorkflowRepository();

    const makeOpenPastDue = async (label: string) => {
      const created = await asActor(
        partnerId,
        () =>
          createRegisterRecordService({
            registerTypeKey: 'undertaking',
            title: `R1096 ${label}`,
            dueAt: '2026-12-01T12:00:00.000Z',
            fieldValues: {
              recipientName: 'R1096 Counterparty',
              undertakingTerms: 'Hold funds to order.',
              givenByPersonId: partnerId,
            },
          }),
        { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
      );
      if (!created.ok) throw new Error(`Create failed: ${created.message}`);
      return created.record;
    };

    const extendedRec = await makeOpenPastDue('extended-mid-flight');
    const dischargedRec = await makeOpenPastDue('discharged-mid-flight');
    const upload = await asActor(
      partnerId,
      () =>
        uploadEvidenceArtifactRecord(
          {
            subjectType: 'register',
            subjectId: dischargedRec.id,
            purpose: 'undertaking_discharge',
            fileName: 'r1096-release.pdf',
            contentType: 'application/pdf',
            bytes: VALID_PDF_BYTES,
          },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    if (!upload.ok) throw new Error(`Upload failed: ${upload.message}`);

    const origListCandidates = TenantRegisterRepository.prototype.listReminderCandidateRecords;
    const origWithTx = TenantRegisterRepository.prototype.withTenantTransaction;
    let mutated = false;
    let extendedVersionBefore = -1;
    let extendedTransitionsBefore = -1;
    let dischargedVersionBefore = -1;
    let dischargedTransitionsBefore = -1;

    const spy = vi
      .spyOn(TenantRegisterRepository.prototype, 'listReminderCandidateRecords')
      .mockImplementation(async function (this: TenantRegisterRepository, ctx, opts) {
        const rows = await origListCandidates.call(this, ctx, opts);
        if (!mutated) {
          mutated = true;
          // Run both concurrent mutations in their own committed TX directly (avoids extension-hook-in-TX guard on the outer job's ALS)
          await origWithTx.call(regRepo, ctxAPartner, async (tx) => {
            const extOut = await regRepo.updateRegisterRecordDetailsInTx(tx, ctxAPartner, {
              recordId: extendedRec.id,
              dueAt: '2027-01-15T12:00:00.000Z',
              updatedById: partnerId,
            });
            extendedVersionBefore = extOut.updatedRecord.rowVersion;

            const disOut = await regRepo.lockAndExecuteTransitionInTx(tx, ctxAPartner, {
              recordId: dischargedRec.id,
              transitionKey: 'discharge',
              actorId: partnerId,
              comment: 'Concurrent discharge after candidate load',
              validateAndCompute: async (locked) => ({
                nextStatus: 'discharged',
                setsDecidedAt: true,
                mergedFieldValues: {
                  ...locked.fieldValues,
                  dischargeEvidenceRefs: [upload.evidenceRef],
                },
              }),
            });
            dischargedVersionBefore = disOut.updatedRecord.rowVersion;
          });
          extendedTransitionsBefore = (await regRepo.listTransitionsForRecord(ctxAPartner, extendedRec.id)).length;
          dischargedTransitionsBefore = (await regRepo.listTransitionsForRecord(ctxAPartner, dischargedRec.id)).length;
        }
        return rows;
      });

    try {
      const outcome = await executeRegisterRemindersForTenant(ctxAReg, {
        triggerSource: 'manual',
        triggeredById: jobActor,
        defaultRunHourLocal: 8,
      });
      expect(outcome.outcome).toBe('executed');
    } finally {
      spy.mockRestore();
    }
    expect(mutated).toBe(true);

    const afterExt = await regRepo.getRegisterRecordById(ctxAPartner, extendedRec.id, {
      viewerId: partnerId,
      hasRestrictedMatterAccess: true,
    });
    const afterExtTransitions = await regRepo.listTransitionsForRecord(ctxAPartner, extendedRec.id);
    expect(afterExt?.status).toBe('open');
    expect(afterExt?.rowVersion).toBe(extendedVersionBefore);
    expect(afterExtTransitions.length).toBe(extendedTransitionsBefore);

    const afterDis = await regRepo.getRegisterRecordById(ctxAPartner, dischargedRec.id, {
      viewerId: partnerId,
      hasRestrictedMatterAccess: true,
    });
    const afterDisTransitions = await regRepo.listTransitionsForRecord(ctxAPartner, dischargedRec.id);
    expect(afterDis?.status).toBe('discharged');
    expect(afterDis?.rowVersion).toBe(dischargedVersionBefore);
    expect(afterDisTransitions.length).toBe(dischargedTransitionsBefore);

    const notifs = await taskRepo.listNotificationsForUser(ctxAPartner, partnerId);
    expect(notifs.some((n) => n.kind === 'register_reminder' && n.recordId === extendedRec.id)).toBe(false);
    expect(notifs.some((n) => n.kind === 'register_reminder' && n.recordId === dischargedRec.id)).toBe(false);
  });

  it('R1100: failed reminder record keeps processing later records and other tenants, exits 1, and sends no duplicates on rerun', async () => {
    const tAlpha = 'r1100-alpha';
    const tBravo = 'r1100-bravo';
    const ctxAlpha = makeCtx(tAlpha, partnerId, ['admin', 'partner', 'risk_compliance']);
    const ctxBravo = makeCtx(tBravo, partnerId, ['admin', 'partner', 'risk_compliance']);

    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tAlpha, environment: 'test' },
        { tenantId: tBravo, environment: 'test' },
      ],
    });
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha, CORE_TENANT_MIGRATIONS);
    await runner.applyUp(ctxBravo, CORE_TENANT_MIGRATIONS);

    const rawBase = structuredClone(getActiveTenantRawBaseConfig()) as Record<string, unknown>;
    const makeCfg = (tenantId: string): TenantConfiguration =>
      loadAndValidateTenantConfig(rawBase, { tenantId, environment: 'test' }, 'test', 'multi_tenant');
    const alphaCfg = makeCfg(tAlpha);
    const bravoCfg = makeCfg(tBravo);

    const seed = async (ctx: TenantContext, cfg: TenantConfiguration) => {
      const store = createSeedStore(new Date(), { includeSyntheticEntraOids: false });
      await importFirmStoreModulesToPostgres({ ctx, tenantConfig: cfg, store, clearFirst: true });
      await getJobRunRepository().clearTenantJobRuns(ctx);
      await getTaskWorkflowRepository().clearTenantData(ctx);
      await getOutboxRepository().clearTenantData(ctx);
      await getKeyDateRepository().clearTenantData(ctx);
      await getRegisterRepository().clearTenantData(ctx);
      return store.matters.find((m) => !m.isStaffMatter && !m.hasEthicalWall && (m.restrictedAccessUserIds?.length ?? 0) === 0)!;
    };

    const alphaMatter = await seed(ctxAlpha, alphaCfg);
    const bravoMatter = await seed(ctxBravo, bravoCfg);

    const regRepo = getRegisterRepository();
    const taskRepo = getTaskWorkflowRepository();
    const dueIso = '2026-12-11T12:00:00.000Z'; // 1 day remaining from 2026-12-10

    await regRepo.createRegisterRecord(ctxAlpha, {
      id: 'REG-R1100-A-FAIL',
      registerTypeKey: 'undertaking',
      reference: 'UND-R1100-A1',
      title: 'R1100 Alpha Failing',
      status: 'open',
      matterId: alphaMatter.id,
      ownerId: partnerId,
      dueAt: dueIso,
      reminderScheduleDays: [7, 1],
      fieldValues: { recipientName: 'Alpha Fail Ltd', undertakingTerms: 'Hold deed', givenByPersonId: partnerId },
      createdById: partnerId,
    });
    await regRepo.createRegisterRecord(ctxAlpha, {
      id: 'REG-R1100-A-OK',
      registerTypeKey: 'undertaking',
      reference: 'UND-R1100-A2',
      title: 'R1100 Alpha Succeeding',
      status: 'open',
      matterId: alphaMatter.id,
      ownerId: partnerId,
      dueAt: dueIso,
      reminderScheduleDays: [7, 1],
      fieldValues: { recipientName: 'Alpha Ok Ltd', undertakingTerms: 'Hold deed', givenByPersonId: partnerId },
      createdById: partnerId,
    });
    await regRepo.createRegisterRecord(ctxBravo, {
      id: 'REG-R1100-B-OK',
      registerTypeKey: 'undertaking',
      reference: 'UND-R1100-B1',
      title: 'R1100 Bravo Succeeding',
      status: 'open',
      matterId: bravoMatter.id,
      ownerId: partnerId,
      dueAt: dueIso,
      reminderScheduleDays: [7, 1],
      fieldValues: { recipientName: 'Bravo Ok Ltd', undertakingTerms: 'Hold deed', givenByPersonId: partnerId },
      createdById: partnerId,
    });

    const host = process.env.PLATFORM_POSTGRES_HOST?.trim() || '127.0.0.1';
    const makeEntry = (tenantId: string) => {
      const slug = tenantId.replace(/-/g, '_');
      return {
        tenantId,
        slug,
        environment: 'test' as const,
        postgresHost: host,
        postgresDatabaseName: `pg_tenant_${slug}_test`,
        postgresRoleName: `role_tenant_${slug}_test`,
        keyVaultUri: `https://kv-${slug.replace(/_/g, '')}-test.vault.azure.net/`,
        packageDir: 'client-not-a-law-firm',
        timeZone: 'Europe/London',
        enabled: true,
      };
    };
    const registry: TenantRegistry = {
      schemaVersion: '1.0.0',
      environment: 'test',
      hostingMode: 'multi_tenant',
      tenants: [makeEntry(tAlpha), makeEntry(tBravo)],
    };

    const origAcquire = TenantRegisterRepository.prototype.tryAcquireReminderDispatchInTx;
    let failCount = 0;
    const spy = vi
      .spyOn(TenantRegisterRepository.prototype, 'tryAcquireReminderDispatchInTx')
      .mockImplementation(async function (this: TenantRegisterRepository, tx, ctx, params) {
        if (ctx.tenantId === tAlpha && params.registerRecordId === 'REG-R1100-A-FAIL') {
          failCount += 1;
          throw new Error('Simulated per-record reminder failure');
        }
        return origAcquire.call(this, tx, ctx, params);
      });

    let sweep1;
    try {
      sweep1 = await runScheduledRegisterRemindersJobSweep({
        registry,
        defaultRunHourLocal: 0,
        tenantConfigOverrideByTenantId: { [tAlpha]: alphaCfg, [tBravo]: bravoCfg },
      });
    } finally {
      spy.mockRestore();
    }

    expect(failCount).toBeGreaterThanOrEqual(1);
    expect(sweep1.exitCode).toBe(1);
    expect(sweep1.failedTenants.some((f) => f.tenantId === tAlpha)).toBe(true);
    expect(sweep1.succeededTenants).toContain(tBravo);

    const alphaNotifs1 = await taskRepo.listNotificationsForUser(ctxAlpha, partnerId);
    const bravoNotifs1 = await taskRepo.listNotificationsForUser(ctxBravo, partnerId);
    expect(alphaNotifs1.filter((n) => n.kind === 'register_reminder' && n.recordId === 'REG-R1100-A-OK')).toHaveLength(1);
    expect(bravoNotifs1.filter((n) => n.kind === 'register_reminder' && n.recordId === 'REG-R1100-B-OK')).toHaveLength(1);

    // Repeat run sends no duplicate reminders
    await runScheduledRegisterRemindersJobSweep({
      registry,
      defaultRunHourLocal: 0,
      tenantConfigOverrideByTenantId: { [tAlpha]: alphaCfg, [tBravo]: bravoCfg },
    });
    const alphaNotifs2 = await taskRepo.listNotificationsForUser(ctxAlpha, partnerId);
    const bravoNotifs2 = await taskRepo.listNotificationsForUser(ctxBravo, partnerId);
    expect(alphaNotifs2.filter((n) => n.kind === 'register_reminder' && n.recordId === 'REG-R1100-A-OK')).toHaveLength(1);
    expect(bravoNotifs2.filter((n) => n.kind === 'register_reminder' && n.recordId === 'REG-R1100-B-OK')).toHaveLength(1);
  });
});
