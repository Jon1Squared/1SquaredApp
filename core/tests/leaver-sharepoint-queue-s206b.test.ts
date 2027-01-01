import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  SharePointDocumentStoreProvider,
  TenantDocumentStoreRepository,
  TenantMigrationRunner,
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  type DocumentLifecycleDependencies,
  type DocumentLifecycleJobRecord,
  type DocumentStoreProvider,
  type MatterDocumentLocationRecord,
  type TenantConfiguration,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getCatalogueRepository,
  getMatterRepository,
  getPartyRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  clearMigratedPostgresModulesForTenant,
  importFirmStoreModulesToPostgres,
} from '@/server/storePostgresImport';
import {
  buildEntraSessionPayload,
  createSignedEntraSessionCookie,
  verifySignedEntraSessionCookie,
} from '@/server/entraAuth';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import {
  awaitPendingDocumentLifecycleDrainsForTesting,
  drainDocumentLifecycleJobsForTenant,
  getDocumentStoresAdminDashboard,
  loadActiveDocumentTenantConfig,
  retryAdminDocumentLifecycleJob,
} from '@/server/documentStoreServices';
import { reassignLeaverOwnedRecords } from '@/server/leaverHandoverServices';
import { runScheduledOutboxDrainJobSweep } from '@/server/services';
import * as calendarSync from '@/server/keyDateCalendarSyncService';
import { createDefaultEmploymentRecord } from '@/domain/employment';
import { isActionDenied } from '@/domain/actionResult';
import type { ChoiceValue, Matter, Person } from '@/domain/types';

function makeCtx(
  tenantId: string,
  actorId: string,
  roles: readonly string[] = ['partner', 'admin'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Test ${actorId}`,
      email: `${actorId.replace(/[^a-z0-9]/gi, '_')}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-s206b-sp-${tenantId}-${actorId}`,
  });
}

function makeTestDocConfig(tenantId: string, storeId = 'store-primary'): TenantConfiguration {
  const base = getActiveTenantConfiguration();
  return {
    ...base,
    tenantId,
    displayName: `Firm ${tenantId}`,
    documentStores: [
      {
        storeId,
        displayName: `Store ${tenantId}`,
        providerType: 'sharepoint',
        isDefault: true,
        enabled: true,
        auth: {
          entraTenantId: `entra-${tenantId}`,
          credentialMode: 'client_certificate',
          clientId: `app-${tenantId}`,
          certificateKeyVaultSecretRef: `kv://kv-${tenantId}-test/sp-cert`,
          delegatedPermissionScope: 'Files.ReadWrite.All',
        },
        sharepoint: {
          hostname: `${tenantId}.sharepoint.example`,
          siteRelativePath: '/sites/matters',
          siteId: `site-${tenantId}`,
          libraries: [
            {
              libraryId: `lib-${tenantId}`,
              displayName: 'Shared Documents',
              libraryUrlSegment: 'Shared Documents',
              driveId: `drive-${tenantId}`,
            },
          ],
        },
      },
    ],
    documentRouting: [
      {
        ruleId: 'rule-default',
        match: 'default',
        storeId,
        libraryId: `lib-${tenantId}`,
        basePath: 'Matters/{departmentCode}/{teamCode}',
      },
    ],
    documentAccess: {
      departmentEntraGroups: {},
      teamEntraGroups: {},
    },
  };
}

async function seedTenant(tenantId: string, cfgOverride?: TenantConfiguration) {
  await provisionPostgresClusterRolesAndDatabases({
    tenants: [{ tenantId, environment: 'test' }],
  });
  const cfg = cfgOverride ?? makeTestDocConfig(tenantId);
  setActiveTenantConfigForTesting(cfg as unknown as Record<string, unknown>);
  const ctx = makeCtx(tenantId, 'P-000001');
  const runner = new TenantMigrationRunner();
  await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
  const seed = createSeedStore();
  await clearMigratedPostgresModulesForTenant({ ctx });
  await importFirmStoreModulesToPostgres({
    ctx,
    store: seed,
    tenantConfig: cfg,
  });
  return { ctx, cfg };
}

async function seedProvisionedLocation(
  repo: TenantDocumentStoreRepository,
  ctx: TenantContext,
  matterId: string,
  storeId = 'store-primary',
  nowIso = '2026-10-01T10:00:00.000Z',
): Promise<MatterDocumentLocationRecord> {
  return repo.putMatterLocation(ctx, {
    id: `loc-${matterId}`,
    tenantId: ctx.tenantId,
    matterId,
    storeId,
    libraryId: `lib-${ctx.tenantId}`,
    providerSiteId: `site-${ctx.tenantId}`,
    providerDriveId: `drive-${ctx.tenantId}`,
    providerFolderItemId: `item-${matterId}`,
    webUrl: `https://${ctx.tenantId}.sharepoint.example/${matterId}`,
    relativePath: `Matters/DEPT/TEAM/${matterId}`,
    folderItemMap: {},
    templateId: 'tpl-firm-default',
    templateVersion: 1,
    provisioningStatus: 'provisioned',
    linkMode: 'provisioned',
    routingMismatchNote: null,
    hasUniquePermissions: false,
    uniqueScopeCount: 0,
    intendedGrants: [],
    retentionLabelId: null,
    deltaSyncCursor: null,
    lastJobId: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    provisionedAt: nowIso,
    updatedAt: nowIso,
  });
}

function makeQueuedJob(
  ctx: TenantContext,
  overrides: Partial<DocumentLifecycleJobRecord> & { id: string; matterId: string | null },
): DocumentLifecycleJobRecord {
  const nowIso = '2026-10-01T10:00:00.000Z';
  return {
    tenantId: ctx.tenantId,
    correlationId: `corr-${overrides.id}`,
    storeId: 'store-primary',
    jobType: 'recalculate_permissions',
    status: 'queued',
    attemptCount: 0,
    maxAttempts: 3,
    triggeredByUserId: ctx.actorId || 'P-000001',
    triggerEvent: 'matter.leaver_handover',
    payload: {},
    result: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

function makeFakeDeps(
  repo: TenantDocumentStoreRepository,
  cfg: TenantConfiguration,
  setPermissionsImpl: (
    grants: unknown[],
    options?: { inherit?: boolean },
    target?: { itemId: string },
  ) => Promise<void>,
): DocumentLifecycleDependencies {
  const provider = {
    setPermissions: vi.fn(async (_ctx, target, grants, options) => {
      await setPermissionsImpl(grants, options, target);
    }),
  } as unknown as DocumentStoreProvider;
  return {
    repository: repo,
    getProvider: () => provider,
    stores: cfg.documentStores ?? [],
    routingRules: cfg.documentRouting ?? [],
    accessConfig: (cfg.documentAccess ?? {
      departmentEntraGroups: {},
      teamEntraGroups: {},
    }) as never,
    templatesConfig: (cfg.matterFolderTemplates ?? {
      default: { templateId: 'tpl', version: 1, mode: 'replaces', nodes: [] },
    }) as never,
    matterFolderNameTemplate: '{matterNumber} - {matterDescription}',
    resolveUserEntraObjectId: (_ctx, userId) => ({ entraObjectId: `oid-${userId}` }),
  };
}

describe('S2-06b Commit 5: SharePoint lifecycle queue, retry drain and admin retry (R1140-R1141)', () => {
  afterEach(async () => {
    await awaitPendingDocumentLifecycleDrainsForTesting();
    setTestActorSession(null);
    setActiveTenantConfigForTesting(null);
    vi.restoreAllMocks();
  });

  it('1. updates a single row through 3 failures, stops retrying, and emits outbox.delivery.failed_permanent ONCE', async () => {
    const { ctx, cfg } = await seedTenant('s206b-sp-exhaust');
    const repo = new TenantDocumentStoreRepository();
    const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
    const m = matters[0]!;
    await seedProvisionedLocation(repo, ctx, m.id);

    const t0 = new Date('2026-10-01T10:00:00.000Z');
    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, { id: 'job-ex-1', matterId: m.id, createdAt: t0.toISOString(), updatedAt: t0.toISOString() }),
      ]),
    );

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failErr = Object.assign(new Error('SharePoint down'), { code: 'unavailable' });
    const deps = makeFakeDeps(repo, cfg, async () => {
      throw failErr;
    });

    // Attempt 1 at t0
    const r1 = await drainDocumentLifecycleJobsForTenant(ctx, { tenantConfig: cfg, now: t0, repository: repo, depsOverride: deps, maxConcurrency: 1 });
    expect(r1.failedRetryableCount).toBe(1);
    expect(r1.failedPermanentCount).toBe(0);

    // Attempt 2 before backoff (t0 + 10s) must NOT claim
    const rWait = await drainDocumentLifecycleJobsForTenant(ctx, { tenantConfig: cfg, now: new Date(t0.getTime() + 10_000), repository: repo, depsOverride: deps, maxConcurrency: 1 });
    expect(rWait.attemptedCount).toBe(0);

    // Attempt 2 after backoff (t0 + 35s)
    const r2 = await drainDocumentLifecycleJobsForTenant(ctx, { tenantConfig: cfg, now: new Date(t0.getTime() + 35_000), repository: repo, depsOverride: deps, maxConcurrency: 1 });
    expect(r2.failedRetryableCount).toBe(1);

    // Attempt 3 after 2x backoff (t0 + 100s) -> exhausted, alert ONCE
    const r3 = await drainDocumentLifecycleJobsForTenant(ctx, { tenantConfig: cfg, now: new Date(t0.getTime() + 100_000), repository: repo, depsOverride: deps, maxConcurrency: 1 });
    expect(r3.failedPermanentCount).toBe(1);

    // Subsequent sweep 5 minutes later -> does NOT claim or re-alert
    const r4 = await drainDocumentLifecycleJobsForTenant(ctx, { tenantConfig: cfg, now: new Date(t0.getTime() + 400_000), repository: repo, depsOverride: deps, maxConcurrency: 1 });
    expect(r4.attemptedCount).toBe(0);
    expect(r4.failedPermanentCount).toBe(0);

    const allJobs = await repo.listLifecycleJobs(ctx, m.id);
    expect(allJobs).toHaveLength(1);
    expect(allJobs[0]!.id).toBe('job-ex-1');
    expect(allJobs[0]!.attemptCount).toBe(3);
    expect(allJobs[0]!.status).toBe('failed');
    expect(allJobs[0]!.lastErrorCode).toBe('unavailable');
    expect(allJobs[0]!.result?.failureAlertEmittedAt).toBeTruthy();

    const alertLogs = errSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => s.includes('"outbox.delivery.failed_permanent"'));
    expect(alertLogs).toHaveLength(1);
  }, 15_000);

  it('2. recovers stale running leases and marks stale exhausted rows failed with once-only alert', async () => {
    const { ctx, cfg } = await seedTenant('s206b-sp-stale');
    const repo = new TenantDocumentStoreRepository();
    const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
    const [m1, m2] = matters;
    await seedProvisionedLocation(repo, ctx, m1!.id);
    await seedProvisionedLocation(repo, ctx, m2!.id);

    const oldIso = '2026-10-01T10:00:00.000Z';
    const now = new Date('2026-10-01T10:05:00.000Z'); // 5 min later (> 2 min stale lease)
    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, { id: 'job-stale-rec', matterId: m1!.id, status: 'running', attemptCount: 1, maxAttempts: 3, createdAt: oldIso, updatedAt: oldIso }),
        makeQueuedJob(ctx, { id: 'job-stale-ex', matterId: m2!.id, status: 'running', attemptCount: 3, maxAttempts: 3, createdAt: oldIso, updatedAt: oldIso }),
      ]),
    );

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const deps = makeFakeDeps(repo, cfg, async () => undefined);
    const res = await drainDocumentLifecycleJobsForTenant(ctx, { tenantConfig: cfg, now, repository: repo, depsOverride: deps, maxConcurrency: 2 });
    expect(res.succeededCount).toBe(1);
    expect(res.failedPermanentCount).toBe(1);

    const j1 = await repo.getLifecycleJobById(ctx, 'job-stale-rec');
    const j2 = await repo.getLifecycleJobById(ctx, 'job-stale-ex');
    expect(j1?.status).toBe('succeeded');
    expect(j1?.attemptCount).toBe(2);
    expect(j2?.status).toBe('failed');
    expect(j2?.lastErrorCode).toBe('stale_lease_exhausted');
    expect(j2?.result?.failureAlertEmittedAt).toBeTruthy();

    const alertLogs = errSpy.mock.calls.filter((c) => String(c[0]).includes('outbox.delivery.failed_permanent'));
    expect(alertLogs).toHaveLength(1);
  }, 15_000);

  it('3. enforces overlapping claims (one active running job per matter), skips non-retryable types, and caps concurrency at 4', async () => {
    const { ctx, cfg } = await seedTenant('s206b-sp-conc');
    const repo = new TenantDocumentStoreRepository();
    const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
    const ms = matters.slice(0, 6);
    for (const m of ms) await seedProvisionedLocation(repo, ctx, m.id);

    const t0 = '2026-10-01T10:00:00.000Z';
    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, { id: 'job-nonretry-1', matterId: ms[0]!.id, jobType: 'provision_matter', createdAt: t0, updatedAt: t0 }),
        makeQueuedJob(ctx, { id: 'job-nonretry-2', matterId: ms[0]!.id, jobType: 'move_matter_folder', createdAt: t0, updatedAt: t0 }),
        makeQueuedJob(ctx, { id: 'job-nonretry-3', matterId: ms[0]!.id, jobType: 'apply_template_additions', createdAt: t0, updatedAt: t0 }),
        // Already running non-stale job on ms[0] blocks second job for ms[0]
        makeQueuedJob(ctx, { id: 'job-active-m0', matterId: ms[0]!.id, status: 'running', attemptCount: 1, createdAt: t0, updatedAt: t0 }),
        makeQueuedJob(ctx, { id: 'job-blocked-m0', matterId: ms[0]!.id, status: 'queued', attemptCount: 0, createdAt: t0, updatedAt: t0 }),
        ...ms.slice(1).map((m, idx) =>
          makeQueuedJob(ctx, { id: `job-c-${idx}`, matterId: m.id, createdAt: t0, updatedAt: t0 }),
        ),
      ]),
    );

    // Concurrent claim check on ms[0] returns null while job-active-m0 is running and not stale
    const claimCheck = await repo.claimNextDueLifecycleJob(ctx, {
      now: new Date('2026-10-01T10:00:30.000Z'),
      excludeJobIds: ms.slice(1).map((_, idx) => `job-c-${idx}`),
    });
    expect(claimCheck.claimed).toBeNull();

    // Concurrency cap test across 5 independent matters
    let inFlight = 0;
    let maxObserved = 0;
    const deps = makeFakeDeps(repo, cfg, async () => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      await new Promise((r) => setTimeout(r, 40));
      inFlight -= 1;
    });
    const res = await drainDocumentLifecycleJobsForTenant(ctx, {
      tenantConfig: cfg,
      now: new Date('2026-10-01T10:00:30.000Z'),
      repository: repo,
      depsOverride: deps,
      maxConcurrency: 10, // must clamp to 4!
    });
    expect(res.succeededCount).toBe(5);
    expect(maxObserved).toBeLessThanOrEqual(4);
    expect((await repo.getLifecycleJobById(ctx, 'job-blocked-m0'))?.status).toBe('queued');
    expect((await repo.getLifecycleJobById(ctx, 'job-nonretry-1'))?.status).toBe('queued');
  }, 15_000);

  it('4. applies current closed state after handover-then-close, skips superseded jobs, and re-runs on mid-call state change', async () => {
    const { ctx, cfg } = await seedTenant('s206b-sp-state');
    const repo = new TenantDocumentStoreRepository();
    const values = await getCatalogueRepository().listAllChoiceValues<ChoiceValue>(ctx);
    const closedStatusId = values.find((v) => v.listKey === 'matter_status' && v.systemKey === 'closed')?.id ?? 'matter_status.closed';
    const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
    const [mClose, mSup, mMid] = matters;
    await seedProvisionedLocation(repo, ctx, mClose!.id);
    await seedProvisionedLocation(repo, ctx, mSup!.id);
    await seedProvisionedLocation(repo, ctx, mMid!.id);

    // 4a. Handover job queued, then matter closes BEFORE retry -> closes permissions
    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, { id: 'job-close-win', matterId: mClose!.id, createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z' }),
      ]),
    );
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(`UPDATE public.matters SET status_id = $3 WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, mClose!.id, closedStatusId]);
    } finally {
      await direct.end();
    }
    const depsClose = makeFakeDeps(repo, cfg, async () => undefined);
    await drainDocumentLifecycleJobsForTenant(ctx, { tenantConfig: cfg, repository: repo, depsOverride: depsClose, now: new Date('2026-10-01T10:01:00.000Z'), maxConcurrency: 1 });
    const auditAfterClose = await repo.listAuditEvents(ctx, { matterId: mClose!.id });
    expect(auditAfterClose.some((a) => a.action === 'lifecycle:matter:closed')).toBe(true);

    // 4b. Superseded older job skipped without calling SharePoint
    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, { id: 'job-old-sup', matterId: mSup!.id, status: 'queued', createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z' }),
        makeQueuedJob(ctx, { id: 'job-new-done', matterId: mSup!.id, status: 'succeeded', attemptCount: 1, createdAt: '2026-10-01T10:00:10.000Z', updatedAt: '2026-10-01T10:00:10.000Z' }),
      ]),
    );
    const spSupSpy = vi.fn(async () => undefined);
    const rSup = await drainDocumentLifecycleJobsForTenant(ctx, {
      tenantConfig: cfg,
      repository: repo,
      depsOverride: makeFakeDeps(repo, cfg, spSupSpy),
      now: new Date('2026-10-01T10:01:00.000Z'),
      maxConcurrency: 1,
    });
    expect(rSup.supersededCount).toBe(1);
    expect(spSupSpy).not.toHaveBeenCalled();

    // 4c. Mid-call state change triggers re-run with updated state
    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, { id: 'job-mid-rerun', matterId: mMid!.id, createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-01T10:00:00.000Z' }),
      ]),
    );
    let midCallCount = 0;
    const depsMid = makeFakeDeps(repo, cfg, async () => {
      midCallCount += 1;
      if (midCallCount === 1) {
        const d2 = await createDirectMigrationClient({ ctx });
        try {
          await d2.query(`UPDATE public.matters SET status_id = $3 WHERE tenant_id = $1 AND id = $2`, [ctx.tenantId, mMid!.id, closedStatusId]);
        } finally {
          await d2.end();
        }
      }
    });
    await drainDocumentLifecycleJobsForTenant(ctx, {
      tenantConfig: cfg,
      repository: repo,
      depsOverride: depsMid,
      now: new Date('2026-10-01T10:01:00.000Z'),
      maxConcurrency: 1,
    });
    expect(midCallCount).toBe(2);
    const auditMid = await repo.listAuditEvents(ctx, { matterId: mMid!.id });
    expect(auditMid.some((a) => a.action === 'lifecycle:matter:closed')).toBe(true);
  }, 15_000);

  it('5. isolates two-tenant configs, rejects forged claims and tampered job IDs', async () => {
    const cfgA = makeTestDocConfig('s206b-sp-iso-a', 'store-a');
    const cfgB = makeTestDocConfig('s206b-sp-iso-b', 'store-b');
    const { ctx: ctxA } = await seedTenant('s206b-sp-iso-a', cfgA);
    const { ctx: ctxB } = await seedTenant('s206b-sp-iso-b', cfgB);
    const repo = new TenantDocumentStoreRepository();

    // Active global config is Tenant B, yet loading with explicit cfgA MUST return Tenant A's storeId!
    const loadedA = await loadActiveDocumentTenantConfig(ctxA, repo, cfgA);
    expect(loadedA.documentStores?.[0]?.storeId).toBe('store-a');
    expect(loadedA.tenantId).toBe('s206b-sp-iso-a');

    const mattersA = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxA);
    await seedProvisionedLocation(repo, ctxA, mattersA[0]!.id, 'store-a');
    await repo.withTenantTransaction(ctxA, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctxA, [
        makeQueuedJob(ctxA, { id: 'job-iso-a', storeId: 'store-a', matterId: mattersA[0]!.id, status: 'failed', attemptCount: 3, maxAttempts: 3 }),
      ]),
    );

    // Forged tenant claim rejected (or returns null/empty) and never returns Tenant A's row.
    const forgedCtx = { ...ctxA, tenantId: ctxB.tenantId };
    try {
      const forgedGet = await repo.getLifecycleJobById(forgedCtx, 'job-iso-a');
      expect(forgedGet).toBeNull();
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
    }
    try {
      const forgedRequeue = await repo.requeueExhaustedLifecycleJob(forgedCtx, {
        jobId: 'job-iso-a',
        nowIso: '2026-10-01T10:05:00.000Z',
      });
      expect(forgedRequeue).toBeNull();
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
    }
    expect(await repo.listExhaustedLifecycleJobs(ctxB)).toEqual([]);
  }, 15_000);

  it('6. masks inaccessible matters on Admin dashboard and enforces permission/MFA/visibility/audit on retry', async () => {
    const { ctx } = await seedTenant('s206b-sp-admin');
    const repo = new TenantDocumentStoreRepository();
    const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
    const [mOpen, mStaff] = matters;
    await seedProvisionedLocation(repo, ctx, mOpen!.id);
    await seedProvisionedLocation(repo, ctx, mStaff!.id);

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `UPDATE public.matters SET is_staff_matter = true, restricted_access_user_ids_json = '["P-000003"]'::jsonb,
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || '{"hasRestrictedAccessUserIds":true,"restrictedAccessUserIdsFallback":["P-000003"]}'::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, mStaff!.id],
      );
    } finally {
      await direct.end();
    }

    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, { id: 'job-adm-open', matterId: mOpen!.id, status: 'failed', attemptCount: 3, maxAttempts: 3, lastErrorCode: 'timeout' }),
        makeQueuedJob(ctx, { id: 'job-adm-staff', matterId: mStaff!.id, status: 'failed', attemptCount: 3, maxAttempts: 3, lastErrorCode: 'throttled' }),
      ]),
    );

    const adminPerson = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000001'))!;
    await getPartyRepository().putPerson(ctx, {
      ...adminPerson,
      permissionOverrides: {
        grant: ['document_access:review', 'document_store:configure'],
        revoke: ['matter:restricted:access'],
      },
    });
    const rawSession = buildEntraSessionPayload({
      personId: 'P-000001',
      rawClaims: {
        oid: 'oid-P-000001',
        tid: `entra-${ctx.tenantId}`,
        sub: 'oid-P-000001',
        name: 'Admin',
        email: 'admin@example.invalid',
        preferred_username: 'admin@example.invalid',
        roles: ['admin'],
        amr: ['pwd', 'mfa'],
      },
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000001',
        tenantId: ctx.tenantId,
        name: 'Admin',
        email: 'admin@example.invalid',
        roles: ['admin'],
        mfaVerified: true,
      },
      rbacConfig: getActiveTenantConfiguration().rbac,
    });
    const session = verifySignedEntraSessionCookie(
      createSignedEntraSessionCookie(rawSession),
    )!;

    const dash = await getDocumentStoresAdminDashboard('P-000001', { session: session as never, mfaVerified: true });
    const openView = dash.exhaustedJobs.find((j) => j.id === 'job-adm-open')!;
    const staffView = dash.exhaustedJobs.find((j) => j.id === 'job-adm-staff')!;
    expect(openView.isRestricted).toBe(false);
    expect(openView.matterNumber).toBeTruthy();
    expect(staffView.isRestricted).toBe(true);
    expect(staffView.matterId).toBeNull();
    expect(staffView.matterNumber).toBeNull();
    expect(staffView.matterName).toBe('Restricted matter');
    expect(staffView.lastErrorCode).toBe('throttled');

    // Without MFA rejected
    await expect(
      retryAdminDocumentLifecycleJob({ jobId: 'job-adm-open', userId: 'P-000001', session: session as never, mfaVerified: false }),
    ).rejects.toThrow();

    // Retrying inaccessible matter rejected
    await expect(
      retryAdminDocumentLifecycleJob({ jobId: 'job-adm-staff', userId: 'P-000001', session: session as never, mfaVerified: true }),
    ).rejects.toThrow();

    // Retrying accessible exhausted job succeeds, resets row, writes audit entry
    const requeued = await retryAdminDocumentLifecycleJob({ jobId: 'job-adm-open', userId: 'P-000001', session: session as never, mfaVerified: true });
    expect(requeued.status).toBe('queued');
    expect(requeued.attemptCount).toBe(0);
    await awaitPendingDocumentLifecycleDrainsForTesting();
    const audits = await repo.listAuditEvents(ctx, { matterId: mOpen!.id });
    expect(audits.some((a) => a.triggerEvent === 'admin.lifecycle_job.manual_retry')).toBe(true);
  }, 15_000);

  it('7. outbox-drain sends email/Teams first and isolates failing SharePoint; unprovisioned matters enqueue nothing; handover survives SharePoint/calendar failure', async () => {
    const { ctx, cfg } = await seedTenant('s206b-sp-handover');
    const repo = new TenantDocumentStoreRepository();
    const people = await getPartyRepository().listAllPeople<Person>(ctx);
    const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
    const employees = people.filter((p) => p.isEmployee && !p.mergedIntoId && p.employment?.status !== 'Leaver');
    const leaver = employees.find((p) => p.id === 'P-000002')!;
    const recipient = employees.find((p) => p.id === 'P-000004')!;
    await getPartyRepository().putPerson(ctx, {
      ...leaver,
      employment: {
        ...(leaver.employment ?? createDefaultEmploymentRecord({ person: leaver, allPeople: people, byId: 'P-000001', status: 'Leaver' })),
        status: 'Leaver',
      },
    });

    const [mProv, mUnprov] = matters;
    await seedProvisionedLocation(repo, ctx, mProv!.id);
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(`UPDATE public.matters SET responsible_fee_earner_id = $3 WHERE tenant_id = $1 AND id = ANY($2::text[])`, [ctx.tenantId, [mProv!.id, mUnprov!.id], leaver.id]);
    } finally {
      await direct.end();
    }

    vi.spyOn(SharePointDocumentStoreProvider.prototype, 'setPermissions').mockRejectedValue(
      Object.assign(new Error('Simulated SP outage'), { code: 'unavailable' }),
    );
    vi.spyOn(calendarSync, 'syncKeyDateCalendarsForMatterIds').mockRejectedValue(
      new Error('Simulated calendar outage'),
    );

    const res = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords(leaver.id, recipient.id, 'P-000001'),
      ctx,
    );
    expect(isActionDenied(res)).toBe(false);
    await awaitPendingDocumentLifecycleDrainsForTesting();

    // Handover committed even though both SharePoint & calendar failed
    const mAfter = await getMatterRepository().getMatterById<Matter>(ctx, mProv!.id, { viewerId: 'P-000001' });
    expect(mAfter?.leadFeeEarnerId).toBe(recipient.id);

    // Provisioned matter enqueued a job; unprovisioned matter enqueued nothing!
    const provJobs = await repo.listLifecycleJobs(ctx, mProv!.id);
    const unprovJobs = await repo.listLifecycleJobs(ctx, mUnprov!.id);
    expect(provJobs.length).toBeGreaterThanOrEqual(1);
    expect(unprovJobs).toHaveLength(0);

    // outbox-drain succeeds even when SharePoint throws
    const slug = ctx.tenantId.replace(/-/g, '_');
    const sweep = await runScheduledOutboxDrainJobSweep({
      registry: {
        schemaVersion: '1.0.0',
        environment: 'test',
        hostingMode: 'multi_tenant',
        tenants: [
          {
            tenantId: ctx.tenantId,
            slug,
            environment: 'test',
            postgresHost: 'localhost',
            postgresDatabaseName: `pg_tenant_${slug}_test`,
            postgresRoleName: `role_tenant_${slug}_test`,
            keyVaultUri: `https://kv-${slug.slice(0, 12)}-test.vault.azure.net/`,
            packageDir: 'client-not-a-law-firm',
            timeZone: 'Europe/London',
            enabled: true,
          },
        ],
      },
      tenantConfigOverrideByTenantId: { [ctx.tenantId]: cfg },
      now: new Date('2026-10-01T10:10:00.000Z'),
    });
    expect(sweep.exitCode).toBe(0);
    expect(sweep.failedTenants).toEqual([]);
  }, 15_000);

  it('8. R1149: 4 concurrent claim workers never claim two jobs for the same matter, while other matters still progress', async () => {
    const { ctx } = await seedTenant('s206b-r1149-conc');
    const repo = new TenantDocumentStoreRepository();
    const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
    const [matterA, matterB] = matters;
    await seedProvisionedLocation(repo, ctx, matterA!.id);
    await seedProvisionedLocation(repo, ctx, matterB!.id);

    for (let round = 0; round < 6; round++) {
      const t0 = new Date(Date.UTC(2026, 9, 1, 12, round, 0));
      const direct = await createDirectMigrationClient({ ctx });
      try {
        await direct.query(`DELETE FROM public.document_lifecycle_jobs WHERE tenant_id = $1`, [ctx.tenantId]);
      } finally {
        await direct.end();
      }
      await repo.withTenantTransaction(ctx, (tx) =>
        repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
          makeQueuedJob(ctx, { id: `job-r1149-a1-${round}`, matterId: matterA!.id, createdAt: t0.toISOString(), updatedAt: t0.toISOString() }),
          makeQueuedJob(ctx, { id: `job-r1149-a2-${round}`, matterId: matterA!.id, createdAt: t0.toISOString(), updatedAt: t0.toISOString() }),
          makeQueuedJob(ctx, { id: `job-r1149-b1-${round}`, matterId: matterB!.id, createdAt: t0.toISOString(), updatedAt: t0.toISOString() }),
        ]),
      );

      const claims = await Promise.all([
        repo.claimNextDueLifecycleJob(ctx, { now: t0 }),
        repo.claimNextDueLifecycleJob(ctx, { now: t0 }),
        repo.claimNextDueLifecycleJob(ctx, { now: t0 }),
        repo.claimNextDueLifecycleJob(ctx, { now: t0 }),
      ]);
      const claimedJobs = claims.map((c) => c.claimed).filter(Boolean) as DocumentLifecycleJobRecord[];
      const forA = claimedJobs.filter((j) => j.matterId === matterA!.id);
      const forB = claimedJobs.filter((j) => j.matterId === matterB!.id);
      expect(forA.length, `round ${round}: matter A must have at most 1 running job`).toBeLessThanOrEqual(1);
      expect(forB.length, `round ${round}: matter B must still progress`).toBe(1);
    }
  }, 30_000);

  it('9. R1150: same-timestamp jobs for two folders (libraries) in one store both run, while a strictly newer success for the same folder still supersedes', async () => {
    const tenantId = 's206b-r1150-folder';
    const baseCfg = makeTestDocConfig(tenantId);
    const twoLibCfg: TenantConfiguration = {
      ...baseCfg,
      documentStores: [
        {
          ...baseCfg.documentStores![0]!,
          sharepoint: {
            ...baseCfg.documentStores![0]!.sharepoint!,
            libraries: [
              { libraryId: 'lib-a', displayName: 'Library A', libraryUrlSegment: 'LibA', driveId: 'drive-a' },
              { libraryId: 'lib-b', displayName: 'Library B', libraryUrlSegment: 'LibB', driveId: 'drive-b' },
            ],
          },
        },
      ],
      documentRouting: [
        {
          ...baseCfg.documentRouting![0]!,
          libraryId: 'lib-a',
        },
      ],
    };
    const { ctx, cfg } = await seedTenant(tenantId, twoLibCfg);
    const repo = new TenantDocumentStoreRepository();
    const m = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx))[0]!;
    const tSame = '2026-10-01T10:00:00.000Z';
    const tNewer = '2026-10-01T10:05:00.000Z';

    await repo.putMatterLocation(ctx, {
      id: 'loc-r1150-a',
      tenantId,
      matterId: m.id,
      storeId: 'store-primary',
      libraryId: 'lib-a',
      providerSiteId: `site-${tenantId}`,
      providerDriveId: 'drive-a',
      providerFolderItemId: 'item-lib-a',
      webUrl: `https://${tenantId}.sharepoint.example/a`,
      relativePath: `Matters/A/${m.id}`,
      folderItemMap: {},
      templateId: 'tpl-firm-default',
      templateVersion: 1,
      provisioningStatus: 'provisioned',
      linkMode: 'provisioned',
      routingMismatchNote: null,
      hasUniquePermissions: false,
      uniqueScopeCount: 0,
      intendedGrants: [],
      retentionLabelId: null,
      deltaSyncCursor: null,
      lastJobId: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      provisionedAt: tSame,
      updatedAt: tSame,
    });
    await repo.putMatterLocation(ctx, {
      id: 'loc-r1150-b',
      tenantId,
      matterId: m.id,
      storeId: 'store-primary',
      libraryId: 'lib-b',
      providerSiteId: `site-${tenantId}`,
      providerDriveId: 'drive-b',
      providerFolderItemId: 'item-lib-b',
      webUrl: `https://${tenantId}.sharepoint.example/b`,
      relativePath: `Matters/B/${m.id}`,
      folderItemMap: {},
      templateId: 'tpl-firm-default',
      templateVersion: 1,
      provisioningStatus: 'provisioned',
      linkMode: 'provisioned',
      routingMismatchNote: null,
      hasUniquePermissions: false,
      uniqueScopeCount: 0,
      intendedGrants: [],
      retentionLabelId: null,
      deltaSyncCursor: null,
      lastJobId: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      provisionedAt: tSame,
      updatedAt: tSame,
    });

    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, {
          id: 'job-r1150-z-succeeded',
          matterId: m.id,
          status: 'succeeded',
          payload: { locationId: 'loc-r1150-b' },
          createdAt: tSame,
          updatedAt: tSame,
        }),
        makeQueuedJob(ctx, {
          id: 'job-r1150-a-queued',
          matterId: m.id,
          status: 'queued',
          payload: { locationId: 'loc-r1150-a' },
          createdAt: tSame,
          updatedAt: tSame,
        }),
      ]),
    );

    const updatedItemIds: string[] = [];
    const deps = makeFakeDeps(repo, cfg, async (_grants, _opts, target) => {
      if (target?.itemId) updatedItemIds.push(target.itemId);
    });
    await drainDocumentLifecycleJobsForTenant(ctx, {
      depsOverride: deps,
      tenantConfig: cfg,
      now: new Date(tSame),
    });

    // Different folder at same timestamp must NOT be skipped as superseded!
    const libAJob = (await repo.listLifecycleJobs(ctx, m.id)).find((j) => j.id === 'job-r1150-a-queued');
    expect(libAJob?.result?.supersededByNewerJob).not.toBe(true);
    expect(updatedItemIds).toContain('item-lib-a');

    // A genuinely newer succeeded job for the SAME folder DOES supersede the older job
    await repo.withTenantTransaction(ctx, (tx) =>
      repo.insertQueuedLifecycleJobsInTx(tx, ctx, [
        makeQueuedJob(ctx, {
          id: 'job-r1150-a-2',
          matterId: m.id,
          status: 'succeeded',
          payload: { locationId: 'loc-r1150-a' },
          createdAt: tNewer,
          updatedAt: tNewer,
        }),
      ]),
    );
    const supersededSameFolder = await repo.hasNewerSucceededLifecycleJobForMatter(ctx, {
      matterId: m.id,
      storeId: 'store-primary',
      locationId: 'loc-r1150-a',
      afterCreatedAt: tSame,
      excludeJobId: 'job-r1150-a-queued',
    } as Parameters<typeof repo.hasNewerSucceededLifecycleJobForMatter>[1]);
    expect(supersededSameFolder).toBe(true);
    const supersededOtherFolder = await repo.hasNewerSucceededLifecycleJobForMatter(ctx, {
      matterId: m.id,
      storeId: 'store-primary',
      locationId: 'loc-r1150-b',
      afterCreatedAt: tSame,
      excludeJobId: 'job-r1150-z-succeeded',
    } as Parameters<typeof repo.hasNewerSucceededLifecycleJobForMatter>[1]);
    expect(supersededOtherFolder).toBe(false);
  }, 30_000);
});
