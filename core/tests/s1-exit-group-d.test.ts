import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantDocumentRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantPartyRepository,
  type TenantContext,
} from '@platform/core';
import { TenantAuditRepository } from '../src/tenancy/auditRepository';
import { createDocumentStorageProvider } from '../src/tenancy/blobStorage';
import { isNestedTxDiagnosticsEnabled } from '../src/tenancy/diagnostics';
import { setGlobalTenantPostgresPoolManagerForTesting } from '../src/tenancy/postgresPoolManager';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import {
  createVerifiedTenantContext,
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  deleteGeneratedDocumentService,
  getDocumentStorage,
  resolveTenantBlobSigningKey,
  resolveTenantContextForStoreUser,
} from '@/server/documentGenerationServices';
import { buildTenantContextForUser } from '@/server/documentStoreServices';
import {
  getTestEntraSessionOverride,
  setTestEntraSessionOverride,
  type VerifiedEntraSessionPayload,
} from '@/server/entraAuth';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';

function makeTenantCtx(
  tenantId: string,
  actorId = 'P-000001',
  roles: readonly string[] = ['partner', 'risk_compliance', 'admin'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Actor ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    correlationId: `s1-exit-d-${tenantId}-${actorId}`,
    environment: 'test',
    hostingMode: 'multi_tenant',
    configuredPostgresHost: process.env.PLATFORM_POSTGRES_HOST ?? '127.0.0.1',
  });
}

function makeEntraSession(
  personId: string,
  tenantId: string,
  roles: string[] = ['partner'],
  mfaVerified = true,
): VerifiedEntraSessionPayload {
  setTestEntraSessionOverride({
    personId,
    tenantId,
    oid: `oid-${tenantId}-${personId}`,
    tid: `tid-${tenantId}`,
    sub: personId,
    email: `${personId.toLowerCase()}@${tenantId}.example`,
    displayName: `Actor ${personId}`,
    entraRoles: roles,
    mappedRoles: roles,
    entraGroups: [],
    mfaVerified,
    amr: mfaVerified ? ['pwd', 'mfa'] : ['pwd'],
    authenticatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const verified = getTestEntraSessionOverride()!;
  setTestEntraSessionOverride(null);
  return verified;
}

describe('Stage 1 exit review — Group D (tenancy, runtime safety & transactions)', () => {
  const originalConfig = getActiveTenantConfiguration();

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(originalConfig as unknown as Record<string, unknown>);
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R962: createVerifiedTenantContext enforces tenant match and production session-less fallbacks fail closed before querying PostgreSQL', async () => {
    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });
    const ctxAlpha = makeTenantCtx(tenantAlpha, 'P-000001');
    const ctxBravo = makeTenantCtx(tenantBravo, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);
    await runner.applyUp(ctxBravo);

    const cfgAlpha = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant' },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant' },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );

    const seed = createSeedStore(new Date('2026-11-15T10:00:00.000Z'));
    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: cfgAlpha as never,
      store: seed,
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      tenantConfig: cfgBravo as never,
      store: seed,
      clearFirst: true,
    });

    // 1. Matching tenant claims succeed for Alpha and Bravo respectively
    const okAlpha = createVerifiedTenantContext(
      { sub: 'P-000001', tenantId: tenantAlpha, roles: ['partner'] },
      cfgAlpha as never,
    );
    expect(okAlpha.tenantId).toBe(tenantAlpha);
    const okBravo = createVerifiedTenantContext(
      { sub: 'P-000001', tenantId: tenantBravo, roles: ['partner'] },
      cfgBravo as never,
    );
    expect(okBravo.tenantId).toBe(tenantBravo);

    // 2. Mismatched tenant claims throw TENANCY_FORGERY_DETECTED (with override AND active config)
    expect(() =>
      createVerifiedTenantContext(
        { sub: 'P-000001', tenantId: tenantBravo, roles: ['partner'] },
        cfgAlpha as never,
      ),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);
    expect(() =>
      createVerifiedTenantContext({ sub: 'P-000001', tenantId: tenantBravo, roles: ['partner'] }),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);
    expect(() =>
      createVerifiedTenantContext(
        { sub: 'P-000001', tenantId: '', roles: ['partner'] },
        cfgAlpha as never,
      ),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);

    // 3. Verified session works even across helpers, while forged session for Bravo fails on Alpha
    const alphaSession = makeEntraSession('P-000001', tenantAlpha);
    const resolvedDocGen = await resolveTenantContextForStoreUser(
      undefined,
      'P-000001',
      alphaSession,
    );
    expect(resolvedDocGen.ctx.tenantId).toBe(tenantAlpha);
    const resolvedDocStore = await buildTenantContextForUser('P-000001', undefined, cfgAlpha as never, {
      session: alphaSession,
    });
    expect(resolvedDocStore.ctx.tenantId).toBe(tenantAlpha);

    const bravoSession = makeEntraSession('P-000001', tenantBravo);
    await expect(
      resolveTenantContextForStoreUser(undefined, 'P-000001', bravoSession),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
    await expect(
      buildTenantContextForUser('P-000001', undefined, cfgAlpha as never, {
        session: bravoSession,
      }),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);

    // 4. Under NODE_ENV='production', non-system session-less calls fail BEFORE any DB query
    const getPersonSpy = vi.spyOn(TenantPartyRepository.prototype, 'getPersonById');
    const listPeopleSpy = vi.spyOn(TenantPartyRepository.prototype, 'listAllPeople');
    setTestEntraSessionOverride(null);
    vi.stubEnv('NODE_ENV', 'production');

    await expect(resolveTenantContextForStoreUser(undefined, 'P-000001')).rejects.toThrow(
      /UNAUTHENTICATED/,
    );
    expect(getPersonSpy).not.toHaveBeenCalled();

    await expect(
      buildTenantContextForUser('P-000001', undefined, cfgAlpha as never),
    ).rejects.toThrow(/UNAUTHENTICATED/);
    expect(listPeopleSpy).not.toHaveBeenCalled();

    // Wait: system:* actors ARE permitted through the session-less prelimCtx gate to DB lookup
    await expect(
      resolveTenantContextForStoreUser(undefined, 'system:cron-worker'),
    ).rejects.toThrow(/was not found/);
    expect(getPersonSpy).toHaveBeenCalledTimes(1);

    await expect(
      buildTenantContextForUser('system:cron-worker', undefined, cfgAlpha as never),
    ).rejects.toThrow(/was not found/);
    expect(listPeopleSpy).toHaveBeenCalledTimes(1);
  });

  it('R963: VITEST alone with NODE_ENV=production never enables dev signing keys, pool override, or diagnostics', () => {
    vi.stubEnv('VITEST', '1');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PLATFORM_ENVIRONMENT', 'dev');
    vi.stubEnv('PLATFORM_BLOB_SIGNING_KEY', '');
    vi.stubEnv('PLATFORM_DIAG_NESTED_TX', '1');

    expect(() =>
      createDocumentStorageProvider('local-fs', { environment: 'dev' } as never),
    ).toThrow(/STORAGE_CONFIG_ERROR/);

    expect(() => resolveTenantBlobSigningKey('not-a-law-firm', 'dev')).toThrow(
      /STORAGE_CONFIG_ERROR/,
    );

    expect(() => setGlobalTenantPostgresPoolManagerForTesting(null)).toThrow(/SECURITY_ERROR/);

    expect(isNestedTxDiagnosticsEnabled()).toBe(false);
  });

  it('R968: deleting a generated document commits soft-delete + audit atomically BEFORE removing the blob and rolls back cleanly on audit failure', async () => {
    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });
    const ctxAlpha = makeTenantCtx(tenantAlpha, 'P-000001');
    const ctxBravo = makeTenantCtx(tenantBravo, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);
    await runner.applyUp(ctxBravo);

    const cfgAlpha = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant' },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant' },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );

    const seed = createSeedStore(new Date('2026-11-15T10:00:00.000Z'));
    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: cfgAlpha as never,
      store: seed,
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      tenantConfig: cfgBravo as never,
      store: seed,
      clearFirst: true,
    });

    const docRepo = new TenantDocumentRepository();
    const matterRepo = new TenantMatterRepository();
    const auditRepo = new TenantAuditRepository();

    await docRepo.offboardTenantData(ctxAlpha).catch(() => undefined);
    await docRepo.offboardTenantData(ctxBravo).catch(() => undefined);

    const alphaMatter = (await matterRepo.listAllMattersUnfiltered<{
      id: string;
      isStaffMatter?: boolean;
      responsiblePartnerId?: string;
    }>(ctxAlpha)).find((m) => !m.isStaffMatter)!;
    const bravoMatter = (await matterRepo.listAllMattersUnfiltered<{
      id: string;
      isStaffMatter?: boolean;
    }>(ctxBravo)).find((m) => !m.isStaffMatter)!;

    const nowIso = '2026-12-07T10:00:00.000Z';
    const seedTplAndDoc = async (
      ctx: TenantContext,
      storage: ReturnType<typeof getDocumentStorage>,
      prefix: string,
      matterId: string,
    ) => {
      const tplId = `TPL-R968-${prefix}`;
      const verId = `TPLV-R968-${prefix}-1`;
      const docId = `DOC-R968-${prefix}`;
      await docRepo.putTemplate(ctx, {
        id: tplId,
        tenantId: ctx.tenantId,
        code: `R968_${prefix}`,
        name: `R968 Template ${prefix}`,
        description: '',
        category: 'General',
        tags: [],
        outputDocumentType: 'letter',
        filenamePattern: '{{matter.reference}}',
        availabilityRules: { sourceContexts: ['matter'] },
        activeVersionId: verId,
        status: 'Active',
        createdByUserId: 'P-000001',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const bytes = new TextEncoder().encode(`R968-DOC-${prefix}`);
      const storedBlob = await storage.putObject(ctx, {
        category: 'documents',
        objectId: docId,
        fileName: `${docId}.docx`,
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes,
      });
      await docRepo.putTemplateVersion(ctx, {
        id: verId,
        tenantId: ctx.tenantId,
        templateId: tplId,
        versionNumber: 1,
        engine: 'basic-merge',
        status: 'Active',
        storageProvider: storedBlob.storageProvider,
        blobKey: storedBlob.blobKey,
        fileName: `${docId}.docx`,
        fileSha256: storedBlob.sha256,
        fileSizeBytes: storedBlob.sizeBytes,
        scanStatus: 'clean',
        extractedPlaceholders: [],
        fieldMappings: {},
        promptedFields: [],
        createdByUserId: 'P-000001',
        createdAt: nowIso,
      });
      await docRepo.putDocument(ctx, {
        id: docId,
        tenantId: ctx.tenantId,
        title: `Doc ${docId}`,
        fileName: `${docId}.docx`,
        documentType: 'letter',
        outputFormat: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileSizeBytes: storedBlob.sizeBytes,
        fileSha256: storedBlob.sha256,
        templateId: tplId,
        templateName: `R968 Template ${prefix}`,
        templateVersionId: verId,
        templateVersionNumber: 1,
        storageProvider: storedBlob.storageProvider,
        storageKey: storedBlob.blobKey,
        generatedByUserId: 'P-000001',
        generatedByName: 'Patrick Partner',
        generatedAt: nowIso,
        primaryMatterId: matterId,
        isDeleted: false,
      });
      return { docId, blobKey: storedBlob.blobKey, bytes };
    };

    const storageBravo = getDocumentStorage(cfgBravo as never);
    const docB = await seedTplAndDoc(ctxBravo, storageBravo, 'B', bravoMatter.id);
    const storageAlpha = getDocumentStorage(cfgAlpha as never);
    const docA = await seedTplAndDoc(ctxAlpha, storageAlpha, 'A', alphaMatter.id);
    const alphaSession = makeEntraSession('P-000001', tenantAlpha, ['partner', 'admin']);
    const bravoSession = makeEntraSession('P-000001', tenantBravo, ['partner', 'admin']);

    try {
      // 1. Forced audit write failure must roll back soft-delete AND keep the physical blob intact
      const auditSpy = vi
        .spyOn(TenantAuditRepository.prototype, 'appendAuditEntries')
        .mockRejectedValueOnce(new Error('FORCED_AUDIT_WRITE_FAILURE'));

      await expect(
        deleteGeneratedDocumentService(docA.docId, 'P-000001', alphaSession),
      ).rejects.toThrow(/FORCED_AUDIT_WRITE_FAILURE/);
      auditSpy.mockRestore();

      const liveAfterFailure = await docRepo.getDocumentById(ctxAlpha, docA.docId, {
        includeRestricted: true,
      });
      expect(liveAfterFailure?.isDeleted).toBe(false);
      const blobAfterFailure = await storageAlpha.getObjectBytes(ctxAlpha, {
        blobKey: docA.blobKey,
      });
      expect(Buffer.from(blobAfterFailure).equals(Buffer.from(docA.bytes))).toBe(true);

      // 2. Two-tenant isolation: cross-tenant document ID and forged tenant claim both fail without touching Bravo's doc/blob
      await expect(
        deleteGeneratedDocumentService(docB.docId, 'P-000001', alphaSession),
      ).rejects.toThrow(/DOCUMENT_NOT_FOUND/);
      await expect(
        deleteGeneratedDocumentService(docA.docId, 'P-000001', bravoSession),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      expect(
        (await docRepo.getDocumentById(ctxBravo, docB.docId, { includeRestricted: true }))
          ?.isDeleted,
      ).toBe(false);
      expect(
        Buffer.from(await storageBravo.getObjectBytes(ctxBravo, { blobKey: docB.blobKey })).equals(
          Buffer.from(docB.bytes),
        ),
      ).toBe(true);

      // 3. Normal delete commits soft-delete + audit AND removes the blob only after commit
      const deletedDoc = await deleteGeneratedDocumentService(docA.docId, 'P-000001', alphaSession);
      expect(deletedDoc.isDeleted).toBe(true);
      const dbAfterDelete = await docRepo.getDocumentById(ctxAlpha, docA.docId, {
        includeRestricted: true,
      });
      expect(dbAfterDelete?.isDeleted).toBe(true);
      const auditsAfterDelete = await auditRepo.listAuditEntriesForRecord(
        ctxAlpha,
        'matter',
        alphaMatter.id,
      );
      expect(
        auditsAfterDelete.some(
          (a) =>
            a.action === 'update' &&
            a.field === 'Generated Document Deleted' &&
            a.newValue === 'Deleted',
        ),
      ).toBe(true);
      await expect(
        storageAlpha.getObjectBytes(ctxAlpha, { blobKey: docA.blobKey }),
      ).rejects.toThrow();
    } finally {
      await storageAlpha.deleteObject(ctxAlpha, { blobKey: docA.blobKey }).catch(() => undefined);
      await storageBravo.deleteObject(ctxBravo, { blobKey: docB.blobKey }).catch(() => undefined);
      await docRepo.offboardTenantData(ctxAlpha).catch(() => undefined);
      await docRepo.offboardTenantData(ctxBravo).catch(() => undefined);
    }
  });
});
