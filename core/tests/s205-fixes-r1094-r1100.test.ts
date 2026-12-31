import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  REGISTER_DOMAIN_ERROR_CODES,
  SharePointDocumentStoreProvider,
  TenantInformationBarrierRepository,
  TenantKeyDateRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantRegisterRepository,
  TenantTaskWorkflowRepository,
  loadAndValidateTenantConfig,
  resolveTenantFromVerifiedToken,
  type TenantConfiguration,
  type TenantContext,
  type TenantRegistry,
} from '../src/index';
import { getKeyDatesConfig } from '@/server/keyDateCalendarSyncService';
import { MATTER_CLOSED_MUTATION_FORBIDDEN_CODE } from '@/server/matterClosureServices';
import { listRegistersWorkspaceDataRecord } from '@/server/registerWorkspaceServices';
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
  ensureMatterDocumentStoreProvisioned,
  flushDocumentLifecycleSyncForTesting,
  getRepositorySingleton,
} from '@/server/documentStoreServices';
import {
  createOrProposeKeyDateRecord,
  createRegisterRecordService,
  executeRegisterRemindersForTenant,
  proposeProvisionalKeyDateRecord,
  rejectProposedKeyDateRecord,
  resetAllDemoData,
  runScheduledRegisterRemindersJobSweep,
  saveMatterRecord,
  supersedeConfirmedKeyDateRecord,
  transitionRegisterRecordService,
  updateMatterLifecycleStatusRecord,
  updateRegisterRecordDetailsService,
  uploadEvidenceArtifactRecord,
  verifyProposedKeyDateRecord,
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

  it('R1097: real provider failure surfaces lifecycleWarning with 1 failed job on both routes, and ordinary saves return without waiting for a slow provider', async () => {
    const matterRepo = new TenantMatterRepository();
    const kdRepo = new TenantKeyDateRepository();
    const regRepo = new TenantRegisterRepository();
    const docRepo = getRepositorySingleton();

    const matters = await matterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctxAPartner);
    let target: import('@/domain/types').Matter | undefined;
    for (const m of matters) {
      if (m.matterStatusId !== 'matter_status.active' || !m.openedAt?.trim() || m.matterNumber.startsWith('DRAFT')) continue;
      if (m.isStaffMatter || m.hasEthicalWall) continue;
      const openKds = await kdRepo.withTenantReadTransaction(ctxAPartner, async (tx) => {
        const res = await tx.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.key_dates WHERE tenant_id = $1 AND matter_id = $2 AND status NOT IN ('met', 'rejected', 'superseded', 'not_applicable', 'cancelled')`,
          [tenantA, m.id],
        );
        return Number(res.rows[0]?.cnt ?? '0');
      });
      const openUnds = await regRepo.countOpenUndertakingsForMatter(ctxAPartner, m.id, partnerId, { hasRestrictedMatterAccess: true });
      if (openKds === 0 && openUnds.totalOpen === 0) {
        target = m;
        break;
      }
    }
    if (!target) {
      const candidate = matters.find((m) => m.matterStatusId === 'matter_status.active' && Boolean(m.openedAt?.trim()) && !m.matterNumber.startsWith('DRAFT') && !m.isStaffMatter && !m.hasEthicalWall)!;
      await kdRepo.withTenantTransaction(ctxAPartner, async (tx) => {
        await tx.query(`UPDATE public.key_dates SET status = 'met' WHERE tenant_id = $1 AND matter_id = $2`, [tenantA, candidate.id]);
      });
      await regRepo.withTenantTransaction(ctxAPartner, async (tx) => {
        await tx.query(`UPDATE public.register_records SET status = 'cancelled' WHERE tenant_id = $1 AND matter_id = $2 AND register_type_key = 'undertaking'`, [tenantA, candidate.id]);
      });
      target = candidate;
    }

    await asActor(partnerId, () => ensureMatterDocumentStoreProvisioned(target!.id, partnerId), { tenantId: tenantA, roles: ['partner', 'fee_earner', 'admin'] });
    const countFailedJobs = async () =>
      (await docRepo.listLifecycleJobs(ctxAPartner, target!.id)).filter((j) => j.status === 'failed').length;
    const baseFailed = await countFailedJobs();

    // 1. Failing provider on updateMatterLifecycleStatusRecord (close)
    const failSpy = vi
      .spyOn(SharePointDocumentStoreProvider.prototype, 'setPermissions')
      .mockRejectedValue(new Error('Simulated SharePoint 503 failure'));
    let closedViaProfile;
    try {
      closedViaProfile = await asActor(
        partnerId,
        () =>
          updateMatterLifecycleStatusRecord(
            target!.id,
            'close',
            { closedAt: '2026-12-10', reason: 'R1097 close test' },
            partnerId,
          ),
        { tenantId: tenantA, roles: ['partner', 'fee_earner', 'admin'] },
      );
      await flushDocumentLifecycleSyncForTesting();
    } finally {
      failSpy.mockRestore();
    }
    expect(closedViaProfile.matter?.matterStatusId, JSON.stringify(closedViaProfile)).toBe('matter_status.closed');
    expect(closedViaProfile.lifecycleWarning).toBeTruthy();
    expect(await countFailedJobs()).toBe(baseFailed + 1);

    // 2. Failing provider on updateMatterLifecycleStatusRecord (reopen)
    const failSpy2 = vi
      .spyOn(SharePointDocumentStoreProvider.prototype, 'setPermissions')
      .mockRejectedValue(new Error('Simulated SharePoint 503 reopen failure'));
    let reopenedViaProfile;
    try {
      reopenedViaProfile = await asActor(
        partnerId,
        () => updateMatterLifecycleStatusRecord(target!.id, 'reopen', { reason: 'R1097 reopen' }, partnerId),
        { tenantId: tenantA, roles: ['partner', 'fee_earner', 'admin'] },
      );
      await flushDocumentLifecycleSyncForTesting();
    } finally {
      failSpy2.mockRestore();
    }
    expect(reopenedViaProfile.matter?.matterStatusId).not.toBe('matter_status.closed');
    expect(reopenedViaProfile.lifecycleWarning).toBeTruthy();
    expect(await countFailedJobs()).toBe(baseFailed + 2);

    // 3. Failing provider on saveMatterRecord (closing transition)
    const failSpy3 = vi
      .spyOn(SharePointDocumentStoreProvider.prototype, 'setPermissions')
      .mockRejectedValue(new Error('Simulated SharePoint 503 save-close failure'));
    let closedViaSave;
    try {
      closedViaSave = await asActor(
        partnerId,
        () =>
          saveMatterRecord(
            {
              ...reopenedViaProfile.matter!,
              matterStatusId: 'matter_status.closed',
              closedAt: '2026-12-10',
            },
            { id: target!.id, byId: partnerId },
          ),
        { tenantId: tenantA, roles: ['partner', 'fee_earner', 'admin'] },
      );
      await flushDocumentLifecycleSyncForTesting();
    } finally {
      failSpy3.mockRestore();
    }
    expect(closedViaSave.errors).toBeUndefined();
    expect(closedViaSave.matter?.matterStatusId).toBe('matter_status.closed');
    expect(closedViaSave.lifecycleWarning).toBeTruthy();
    expect(await countFailedJobs()).toBe(baseFailed + 3);

    // 4. Ordinary save (already closed -> title edit, no lifecycle transition) returns WITHOUT waiting for slow provider
    let releaseProvider!: () => void;
    let providerFinished = false;
    const gate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const origSetPerms = SharePointDocumentStoreProvider.prototype.setPermissions;
    const slowSpy = vi
      .spyOn(SharePointDocumentStoreProvider.prototype, 'setPermissions')
      .mockImplementation(async function (this: SharePointDocumentStoreProvider, ...args) {
        await gate;
        const snap = await origSetPerms.apply(this, args);
        providerFinished = true;
        return snap;
      });
    try {
      const ordinarySave = await asActor(
        partnerId,
        () =>
          saveMatterRecord(
            {
              ...closedViaSave.matter!,
              title: `${closedViaSave.matter!.title} (edited)`,
            },
            { id: target!.id, byId: partnerId },
          ),
        { tenantId: tenantA, roles: ['partner', 'fee_earner', 'admin'] },
      );
      expect(ordinarySave.errors).toBeUndefined();
      expect(providerFinished).toBe(false);
    } finally {
      releaseProvider();
      await flushDocumentLifecycleSyncForTesting();
      slowSpy.mockRestore();
    }
  });

  it('R1098: key date routes return identical replies for hidden open vs closed matters across staff matters and information barriers', async () => {
    const matterRepo = new TenantMatterRepository();
    const kdRepo = new TenantKeyDateRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const ctxAAdmin = makeCtx(tenantA, 'P-000001', ['admin']);
    const kdCfg = await getKeyDatesConfig({ ctx: ctxAAdmin });
    const firstKdTypeId = kdCfg.keyDateTypes?.[0]?.id;
    if (!firstKdTypeId) throw new Error('Expected at least one keyDateType');

    const matters = await matterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctxAPartner);
    const activeMatters = matters.filter(
      (m) =>
        m.matterStatusId === 'matter_status.active' &&
        Boolean(m.openedAt?.trim()) &&
        !m.matterNumber.startsWith('DRAFT') &&
        !m.isStaffMatter &&
        !m.hasEthicalWall,
    );
    const staffMatter = activeMatters[0]!;
    const barrierMatter = activeMatters[1]!;

    // Restrict staffMatter to partnerId only
    await matterRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `UPDATE public.matters
            SET is_staff_matter = true,
                restricted_access_user_ids_json = $3::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [tenantA, staffMatter.id, JSON.stringify([partnerId])],
      );
    });

    // Place an active information barrier on barrierMatter denying P-000005 (non-restricted fee earner)
    const probeActorId = 'P-000005';
    await barrierRepo.withTenantTransaction(ctxAAdmin, async (tx) => {
      await barrierRepo.createBarrierInTx(tx, ctxAAdmin, {
        name: 'R1098 Test Wall',
        reason: 'Opacity check on closed matter',
        sourceKind: 'manual',
        approvedByPersonId: 'P-000001',
        approvedAtIso: '2026-12-01T10:00:00.000Z',
        createdByPersonId: 'P-000001',
        targets: [{ targetType: 'matter', targetId: barrierMatter.id }],
        principals: [{ personId: probeActorId, effect: 'deny' }],
      });
    });

    // Seed one provisional, one awaiting_verification, and one confirmed key date on each matter
    const seedKds = async (matterId: string, prefix: string) => {
      await kdRepo.withTenantTransaction(ctxAPartner, async (tx) => {
        for (const [suffix, status] of [
          ['prov', 'provisional'],
          ['prop', 'awaiting_verification'],
          ['conf', 'confirmed'],
        ] as const) {
          await tx.query(
            `INSERT INTO public.key_dates (
               id, tenant_id, matter_id, key_date_type_id, category, title, due_date,
               status, source, team_id, verification_json, created_by_id, created_at,
               updated_by_id, updated_at, version
             ) VALUES (
               $1, $2, $3, $4, 'custom', $5, '2027-06-01',
               $6, 'manual', 'T-000001', '{}'::jsonb, $7, NOW(), $7, NOW(), 1
             )`,
            [`KD-R1098-${prefix}-${suffix}`, tenantA, matterId, firstKdTypeId, `R1098 ${prefix} ${suffix}`, status, partnerId],
          );
        }
      });
      return {
        provId: `KD-R1098-${prefix}-prov`,
        propId: `KD-R1098-${prefix}-prop`,
        confId: `KD-R1098-${prefix}-conf`,
      };
    };

    const callAllRoutes = async (matterId: string, ids: { provId: string; propId: string; confId: string }) => {
      const opts = { tenantId: tenantA, roles: ['fee_earner'] };
      const createRes = await asActor(
        probeActorId,
        () =>
          createOrProposeKeyDateRecord(
            { matterId, keyDateTypeId: firstKdTypeId, title: 'Probe', dueDate: '2027-07-01', intent: 'provisional' },
            probeActorId,
          ),
        opts,
      );
      const proposeRes = await asActor(probeActorId, () => proposeProvisionalKeyDateRecord(ids.provId, probeActorId), opts);
      const verifyRes = await asActor(probeActorId, () => verifyProposedKeyDateRecord(ids.propId, probeActorId), opts);
      const rejectRes = await asActor(probeActorId, () => rejectProposedKeyDateRecord(ids.propId, 'probe', probeActorId), opts);
      const supersedeRes = await asActor(
        probeActorId,
        () => supersedeConfirmedKeyDateRecord(ids.confId, { dueDate: '2027-08-01', intent: 'provisional' }, 'probe', probeActorId),
        opts,
      );
      const norm = (r: Record<string, unknown>) => ({ ok: r.ok, error: r.error, code: r.code });
      return {
        create: norm(createRes),
        propose: norm(proposeRes),
        verify: norm(verifyRes),
        reject: norm(rejectRes),
        supersede: norm(supersedeRes),
      };
    };

    const closeMatter = async (matterId: string) => {
      await matterRepo.withTenantTransaction(ctxAPartner, async (tx) => {
        await tx.query(
          `UPDATE public.matters SET status_id = 'matter_status.closed', closed_on = '2026-12-01' WHERE tenant_id = $1 AND id = $2`,
          [tenantA, matterId],
        );
      });
    };

    for (const [label, matterId] of [
      ['staff', staffMatter.id],
      ['barrier', barrierMatter.id],
    ] as const) {
      const ids = await seedKds(matterId, label);
      const openReplies = await callAllRoutes(matterId, ids);
      await closeMatter(matterId);
      const closedReplies = await callAllRoutes(matterId, ids);
      expect(closedReplies, `${label} matter open vs closed parity`).toEqual(openReplies);
      for (const reply of Object.values(closedReplies)) {
        expect(reply.ok).toBe(false);
        expect(reply.code).not.toBe(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);
        expect(String(reply.error ?? '')).not.toContain(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);
      }
    }
  });

  it('R1102: allows rejecting proposed key date on closed matter and returns plain sentences without code prefixes', async () => {
    const matterRepo = new TenantMatterRepository();
    const kdRepo = new TenantKeyDateRepository();
    const ctxAAdmin = makeCtx(tenantA, 'P-000001', ['admin']);
    const kdCfg = await getKeyDatesConfig({ ctx: ctxAAdmin });
    const firstKdTypeId = kdCfg.keyDateTypes?.[0]?.id;
    if (!firstKdTypeId) throw new Error('Expected at least one keyDateType');

    const matters = await matterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctxAPartner);
    const matter = matters.find(
      (m) =>
        m.matterStatusId === 'matter_status.active' &&
        Boolean(m.openedAt?.trim()) &&
        !m.matterNumber.startsWith('DRAFT') &&
        !m.isStaffMatter &&
        !m.hasEthicalWall,
    )!;

    // Create proposed key date while matter is open (isCritical forces awaiting_verification), then close the matter
    const propCreated = await asActor(
      'P-000005',
      () =>
        createOrProposeKeyDateRecord(
          {
            matterId: matter.id,
            keyDateTypeId: firstKdTypeId,
            title: 'R1102 Proposed',
            dueDate: '2027-06-01',
            isCritical: true,
            intent: 'propose',
            responsiblePersonIds: ['P-000005'],
          },
          'P-000005',
        ),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    if (!propCreated.ok || !propCreated.keyDate) {
      throw new Error(`Expected proposed KD created: ${propCreated.error}`);
    }
    const propKdId = propCreated.keyDate.id;
    await kdRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `UPDATE public.key_dates SET status = 'awaiting_verification' WHERE tenant_id = $1 AND id = $2`,
        [tenantA, propKdId],
      );
      await tx.query(
        `UPDATE public.matters SET status_id = 'matter_status.closed', closed_on = '2026-12-01' WHERE tenant_id = $1 AND id = $2`,
        [tenantA, matter.id],
      );
    });

    // 1. Rejecting a proposed key date on a closed matter MUST succeed
    const rejRes = await asActor(
      partnerId,
      () => rejectProposedKeyDateRecord(propKdId, 'No longer required', partnerId),
      { tenantId: tenantA, roles: ['partner', 'risk_compliance'] },
    );
    expect(rejRes.ok, rejRes.ok ? '' : rejRes.error).toBe(true);
    expect(rejRes.keyDate?.status).toBe('provisional');

    // 2. Closed-matter key date create returns plain sentence with code separate
    const kdBlocked = await asActor(
      partnerId,
      () =>
        createOrProposeKeyDateRecord(
          { matterId: matter.id, keyDateTypeId: firstKdTypeId, title: 'Blocked', dueDate: '2027-06-01', intent: 'provisional' },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(kdBlocked.ok).toBe(false);
    expect(kdBlocked.code).toBe(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);
    expect(kdBlocked.error).not.toContain(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);

    // 3. Closed-matter undertaking create returns plain sentence with code separate
    const undBlocked = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'Blocked undertaking',
          matterId: matter.id,
          fieldValues: { recipientName: 'R1102 Bank', undertakingTerms: 'Hold.', givenByPersonId: partnerId },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(undBlocked.ok).toBe(false);
    if (!undBlocked.ok) {
      expect(undBlocked.code).toBe(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);
      expect(undBlocked.message).not.toContain(MATTER_CLOSED_MUTATION_FORBIDDEN_CODE);
    }

    // 4. REGISTER_IMMUTABLE_FIELD and UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED return plain sentences
    const createdOpen = await asActor(
      partnerId,
      () =>
        createRegisterRecordService({
          registerTypeKey: 'undertaking',
          title: 'R1102 Open Undertaking',
          fieldValues: { recipientName: 'R1102 Bank', undertakingTerms: 'Hold.', givenByPersonId: partnerId },
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    if (!createdOpen.ok) throw new Error(createdOpen.message);

    const immutRes = await asActor(
      partnerId,
      () =>
        updateRegisterRecordDetailsService(
          { recordId: createdOpen.record.id, fieldValues: { givenByPersonId: feeEarnerId } },
          partnerId,
        ),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(immutRes.ok).toBe(false);
    if (!immutRes.ok) {
      expect(immutRes.code).toBe(REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD);
      expect(immutRes.message).not.toContain(REGISTER_DOMAIN_ERROR_CODES.IMMUTABLE_FIELD);
    }

    const noEvidRes = await asActor(
      partnerId,
      () =>
        transitionRegisterRecordService({
          recordId: createdOpen.record.id,
          transitionKey: 'discharge',
          expectedRowVersion: createdOpen.record.rowVersion,
        }),
      { tenantId: tenantA, roles: ['partner', 'fee_earner'] },
    );
    expect(noEvidRes.ok).toBe(false);
    if (!noEvidRes.ok) {
      expect(noEvidRes.code).toBe(REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED);
      expect(noEvidRes.message).not.toContain(REGISTER_DOMAIN_ERROR_CODES.UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED);
    }
  });

  it('R1099: openUndertakingsOnMattersOnly filters server-side across pages with exact total and visibility rules', async () => {
    const matterRepo = new TenantMatterRepository();
    const regRepo = new TenantRegisterRepository();
    const viewerId = 'P-000005';

    const matters = await matterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctxAPartner);
    const nonRestricted = matters.filter((m) => !m.isStaffMatter && !m.hasEthicalWall && (m.restrictedAccessUserIds?.length ?? 0) === 0);
    const visibleMatter = nonRestricted[0]!;
    const hiddenMatter = nonRestricted[1]!;

    // Restrict hiddenMatter to partnerId only so P-000005 cannot view it
    await matterRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `UPDATE public.matters
            SET is_staff_matter = true,
                restricted_access_user_ids_json = $3::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [tenantA, hiddenMatter.id, JSON.stringify([partnerId])],
      );
      // Clear any pre-existing undertakings so our expected total is exact
      await tx.query(
        `DELETE FROM public.register_records WHERE tenant_id = $1 AND register_type_key = 'undertaking'`,
        [tenantA],
      );
    });

    // Insert 55 newer non-matching undertakings (standalone with matter_id = NULL) to fill page 1
    for (let i = 1; i <= 55; i++) {
      await regRepo.createRegisterRecord(ctxAPartner, {
        id: `REG-R1099-FILL-${i}`,
        registerTypeKey: 'undertaking',
        reference: `UND-R1099-F${i}`,
        title: `Standalone filler ${i}`,
        status: 'open',
        matterId: null,
        ownerId: viewerId,
        createdById: viewerId,
        fieldValues: { recipientName: 'Filler LLP', undertakingTerms: 'Standalone', givenByPersonId: viewerId },
      });
    }
    // Insert 1 visible match on page 2 (older updated_at) and 1 hidden match on page 2
    const visibleMatchId = 'REG-R1099-MATCH-VIS';
    const hiddenMatchId = 'REG-R1099-MATCH-HID';
    await regRepo.createRegisterRecord(ctxAPartner, {
      id: visibleMatchId,
      registerTypeKey: 'undertaking',
      reference: 'UND-R1099-VIS',
      title: 'Visible page-2 match',
      status: 'open',
      matterId: visibleMatter.id,
      ownerId: viewerId,
      createdById: viewerId,
      fieldValues: { recipientName: 'Visible Bank', undertakingTerms: 'Hold deed', givenByPersonId: viewerId },
    });
    await regRepo.createRegisterRecord(ctxAPartner, {
      id: hiddenMatchId,
      registerTypeKey: 'undertaking',
      reference: 'UND-R1099-HID',
      title: 'Hidden page-2 match',
      status: 'open',
      matterId: hiddenMatter.id,
      ownerId: partnerId,
      createdById: partnerId,
      fieldValues: { recipientName: 'Hidden Bank', undertakingTerms: 'Secret', givenByPersonId: partnerId },
    });
    await regRepo.withTenantTransaction(ctxAPartner, async (tx) => {
      await tx.query(
        `UPDATE public.register_records
            SET updated_at = '2026-01-01T00:00:00.000Z',
                created_at = '2026-01-01T00:00:00.000Z'
          WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenantA, [visibleMatchId, hiddenMatchId]],
      );
    });

    const pageRes = await asActor(
      viewerId,
      () =>
        listRegistersWorkspaceDataRecord(
          {
            registerTypeKey: 'undertaking',
            openUndertakingsOnMattersOnly: true,
            page: 1,
            pageSize: 50,
          },
          viewerId,
        ),
      { tenantId: tenantA, roles: ['fee_earner'] },
    );
    expect(pageRes.ok).toBe(true);
    if (!pageRes.ok) throw new Error(pageRes.message);
    expect(pageRes.totalCount).toBe(1);
    expect(pageRes.totalPages).toBe(1);
    expect(pageRes.records.map((r) => r.id)).toEqual([visibleMatchId]);
  });
});
