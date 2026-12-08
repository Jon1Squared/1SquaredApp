import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildValidDocxArchive,
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantDocumentRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantPartyRepository,
  type TemplatePackageManifest,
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
import type { Matter } from '@/domain/types';
import {
  deleteGeneratedDocumentService,
  getDocumentStorage,
  importTemplatePackageService,
  resolveTenantBlobSigningKey,
  resolveTenantContextForStoreUser,
  uploadTemplateDraftService,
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

    const alphaMatter = (await matterRepo.listAllMattersUnfiltered<Matter>(ctxAlpha)).find(
      (m) => !m.isStaffMatter,
    )!;
    const bravoMatter = (await matterRepo.listAllMattersUnfiltered<Matter>(ctxBravo)).find(
      (m) => !m.isStaffMatter,
    )!;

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

  it('R969: concurrent template uploads under Promise.all serialise into distinct versions with matching hashes, unique blobs, atomic audit, and rollback cleanup', async () => {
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
    await docRepo.offboardTenantData(ctxAlpha).catch(() => undefined);
    await docRepo.offboardTenantData(ctxBravo).catch(() => undefined);

    const alphaSession = makeEntraSession('P-000001', tenantAlpha, ['partner', 'admin']);
    const bravoSession = makeEntraSession('P-000001', tenantBravo, ['partner', 'admin']);

    const bytesV1 = buildValidDocxArchive({
      paragraphs: [{ text: 'R969 Base Version One {{matter.title}}' }],
    });
    const bytesV2 = buildValidDocxArchive({
      paragraphs: [{ text: 'R969 Concurrent Upload Bravo-Zulu {{matter.title}}' }],
    });
    const bytesV3 = buildValidDocxArchive({
      paragraphs: [{ text: 'R969 Concurrent Upload Charlie-Delta {{matter.title}} extra' }],
    });
    const sha256 = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
    const expectedHashV2 = sha256(bytesV2);
    const expectedHashV3 = sha256(bytesV3);
    expect(expectedHashV2).not.toBe(expectedHashV3);

    const uploadedBlobKeys: string[] = [];
    try {
      // Seed Bravo template independently (Bravo stays v1 only)
      setActiveTenantConfigForTesting(cfgBravo as unknown as Record<string, unknown>);
      const bravoInitial = await uploadTemplateDraftService(
        {
          templateId: 'TPL-R969-BRAVO-ONLY',
          code: 'R969_SHARED_CODE',
          name: 'Bravo Isolated Template',
          description: 'Bravo template',
          category: 'General',
          outputDocumentType: 'letter',
          filenamePattern: '{{matter.reference}}',
          availabilityRules: { sourceContexts: ['matter'] },
          fileName: 'bravo-v1.docx',
          docxBase64: Buffer.from(bytesV1).toString('base64'),
        },
        'P-000001',
        bravoSession,
      );
      expect(bravoInitial.version.versionNumber).toBe(1);

      // Seed Alpha v1
      setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
      const storageAlpha = getDocumentStorage(cfgAlpha as never);
      const alphaInitial = await uploadTemplateDraftService(
        {
          templateId: 'TPL-R969-ALPHA',
          code: 'R969_SHARED_CODE',
          name: 'Alpha Race Template',
          description: 'Alpha template',
          category: 'General',
          outputDocumentType: 'letter',
          filenamePattern: '{{matter.reference}}',
          availabilityRules: { sourceContexts: ['matter'] },
          fileName: 'alpha-v1.docx',
          docxBase64: Buffer.from(bytesV1).toString('base64'),
        },
        'P-000001',
        alphaSession,
      );
      uploadedBlobKeys.push(alphaInitial.version.blobKey);
      expect(alphaInitial.version.versionNumber).toBe(1);

      // 1. Concurrent uploads to the SAME Alpha template via Promise.all must produce V2 & V3 with distinct blobs and exact hashes
      const [concurrentA, concurrentB] = await Promise.all([
        uploadTemplateDraftService(
          {
            templateId: alphaInitial.template.id,
            code: alphaInitial.template.code,
            name: 'Alpha Race Template',
            description: 'Concurrent 2',
            category: 'General',
            outputDocumentType: 'letter',
            filenamePattern: '{{matter.reference}}',
            availabilityRules: { sourceContexts: ['matter'] },
            fileName: 'concurrent-a.docx',
            docxBase64: Buffer.from(bytesV2).toString('base64'),
          },
          'P-000001',
          alphaSession,
        ),
        uploadTemplateDraftService(
          {
            templateId: alphaInitial.template.id,
            code: alphaInitial.template.code,
            name: 'Alpha Race Template',
            description: 'Concurrent 3',
            category: 'General',
            outputDocumentType: 'letter',
            filenamePattern: '{{matter.reference}}',
            availabilityRules: { sourceContexts: ['matter'] },
            fileName: 'concurrent-b.docx',
            docxBase64: Buffer.from(bytesV3).toString('base64'),
          },
          'P-000001',
          alphaSession,
        ),
      ]);
      uploadedBlobKeys.push(concurrentA.version.blobKey, concurrentB.version.blobKey);

      const versionNumbers = [
        concurrentA.version.versionNumber,
        concurrentB.version.versionNumber,
      ].sort((x, y) => x - y);
      expect(versionNumbers).toEqual([2, 3]);
      expect(concurrentA.version.blobKey).not.toBe(concurrentB.version.blobKey);
      expect(concurrentA.version.fileSha256).toBe(expectedHashV2);
      expect(concurrentB.version.fileSha256).toBe(expectedHashV3);

      const persistedVersions = await docRepo.listVersionsForTemplate(
        ctxAlpha,
        alphaInitial.template.id,
      );
      expect(persistedVersions.map((v) => v.versionNumber).sort((x, y) => x - y)).toEqual([1, 2, 3]);

      const storedBytesA = await storageAlpha.getObjectBytes(ctxAlpha, {
        blobKey: concurrentA.version.blobKey,
      });
      const storedBytesB = await storageAlpha.getObjectBytes(ctxAlpha, {
        blobKey: concurrentB.version.blobKey,
      });
      expect(Buffer.from(storedBytesA).equals(Buffer.from(bytesV2))).toBe(true);
      expect(Buffer.from(storedBytesB).equals(Buffer.from(bytesV3))).toBe(true);

      // 2. Forced TX failure during upload must clean up the newly uploaded orphan blob & leave version count at 3
      const putSpy = vi.spyOn(storageAlpha, 'putObject');
      const auditSpy = vi
        .spyOn(TenantAuditRepository.prototype, 'appendAuditEntries')
        .mockRejectedValueOnce(new Error('FORCED_R969_AUDIT_FAILURE'));

      await expect(
        uploadTemplateDraftService(
          {
            templateId: alphaInitial.template.id,
            code: alphaInitial.template.code,
            name: 'Alpha Race Template',
            description: 'Rollback check',
            category: 'General',
            outputDocumentType: 'letter',
            filenamePattern: '{{matter.reference}}',
            availabilityRules: { sourceContexts: ['matter'] },
            fileName: 'rollback.docx',
            docxBase64: Buffer.from(bytesV2).toString('base64'),
          },
          'P-000001',
          alphaSession,
        ),
      ).rejects.toThrow(/FORCED_R969_AUDIT_FAILURE/);
      auditSpy.mockRestore();

      const putResult = await putSpy.mock.results[0]?.value;
      putSpy.mockRestore();
      expect(putResult?.blobKey).toBeTruthy();
      await expect(
        storageAlpha.getObjectBytes(ctxAlpha, { blobKey: putResult.blobKey }),
      ).rejects.toThrow();
      expect(
        (await docRepo.listVersionsForTemplate(ctxAlpha, alphaInitial.template.id)).length,
      ).toBe(3);

      // 3. Two-tenant isolation: forged Bravo session on Alpha rejects, and Bravo template stays at v1
      await expect(
        uploadTemplateDraftService(
          {
            templateId: alphaInitial.template.id,
            code: alphaInitial.template.code,
            name: 'Forged Cross-Tenant Upload',
            description: 'Forged',
            category: 'General',
            outputDocumentType: 'letter',
            filenamePattern: '{{matter.reference}}',
            availabilityRules: { sourceContexts: ['matter'] },
            fileName: 'forged.docx',
            docxBase64: Buffer.from(bytesV2).toString('base64'),
          },
          'P-000001',
          bravoSession,
        ),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
      expect(await docRepo.getTemplateById(ctxBravo, alphaInitial.template.id)).toBeNull();
      expect(
        (await docRepo.listVersionsForTemplate(ctxBravo, bravoInitial.template.id)).map(
          (v) => v.versionNumber,
        ),
      ).toEqual([1]);
    } finally {
      const storageAlphaCleanup = getDocumentStorage(cfgAlpha as never);
      for (const key of uploadedBlobKeys) {
        await storageAlphaCleanup.deleteObject(ctxAlpha, { blobKey: key }).catch(() => undefined);
      }
      await docRepo.offboardTenantData(ctxAlpha).catch(() => undefined);
      await docRepo.offboardTenantData(ctxBravo).catch(() => undefined);
    }
  });

  it('R998: concurrent package import (by code) and UI upload (by ID) on the same template across 10 Promise.all rounds produce zero 40P01 deadlocks and consecutive versions with two-tenant isolation', async () => {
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
    await docRepo.offboardTenantData(ctxAlpha).catch(() => undefined);
    await docRepo.offboardTenantData(ctxBravo).catch(() => undefined);

    const alphaSession = makeEntraSession('P-000001', tenantAlpha, ['partner', 'admin']);
    const bravoSession = makeEntraSession('P-000001', tenantBravo, ['partner', 'admin']);

    const bytesBase = buildValidDocxArchive({
      paragraphs: [{ text: 'R998 Initial Template {{matter.title}}' }],
    });
    const bytesImport = buildValidDocxArchive({
      paragraphs: [{ text: 'R998 Concurrent Import By Code {{matter.title}}' }],
    });
    const bytesUpload = buildValidDocxArchive({
      paragraphs: [{ text: 'R998 Concurrent Upload By ID {{matter.title}}' }],
    });
    const sha256 = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');

    const uploadedBlobKeys: { ctx: TenantContext; storage: ReturnType<typeof getDocumentStorage>; key: string }[] = [];
    try {
      setActiveTenantConfigForTesting(cfgBravo as unknown as Record<string, unknown>);
      const storageBravo = getDocumentStorage(cfgBravo as never);
      const bravoInitial = await uploadTemplateDraftService(
        {
          templateId: 'TPL-R998-BRAVO',
          code: 'R998_LOCK_ORDER',
          name: 'Bravo Isolated R998',
          description: 'Bravo isolated template',
          category: 'General',
          outputDocumentType: 'letter',
          filenamePattern: '{{matter.reference}}',
          availabilityRules: { sourceContexts: ['matter'] },
          fileName: 'bravo-v1.docx',
          docxBase64: Buffer.from(bytesBase).toString('base64'),
        },
        'P-000001',
        bravoSession,
      );
      uploadedBlobKeys.push({ ctx: ctxBravo, storage: storageBravo, key: bravoInitial.version.blobKey });

      setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
      const storageAlpha = getDocumentStorage(cfgAlpha as never);
      const alphaInitial = await uploadTemplateDraftService(
        {
          templateId: 'TPL-R998-ALPHA',
          code: 'R998_LOCK_ORDER',
          name: 'Alpha Concurrent R998',
          description: 'Alpha base template',
          category: 'General',
          outputDocumentType: 'letter',
          filenamePattern: '{{matter.reference}}',
          availabilityRules: { sourceContexts: ['matter'] },
          fileName: 'alpha-v1.docx',
          docxBase64: Buffer.from(bytesBase).toString('base64'),
        },
        'P-000001',
        alphaSession,
      );
      uploadedBlobKeys.push({ ctx: ctxAlpha, storage: storageAlpha, key: alphaInitial.version.blobKey });
      expect(alphaInitial.version.versionNumber).toBe(1);

      const pkgByCode: TemplatePackageManifest = {
        packageFormatVersion: '1.0',
        exportedAt: '2026-12-07T10:00:00.000Z',
        template: {
          code: alphaInitial.template.code,
          name: 'Alpha Concurrent R998',
          description: 'Imported concurrently by code',
          category: 'General',
          tags: ['r998'],
          outputDocumentType: 'letter',
          filenamePattern: '{{matter.reference}}',
          availabilityRules: { sourceContexts: ['matter'] },
        },
        version: {
          engine: 'basic_merge',
          fileName: 'import-by-code.docx',
          fileSha256: sha256(bytesImport),
          docxBase64: Buffer.from(bytesImport).toString('base64'),
          fieldMappings: {},
          promptedFields: [],
          changeNote: 'Package import by code',
        },
      };

      for (let round = 1; round <= 10; round++) {
        const [imported, uploaded] = await Promise.all([
          importTemplatePackageService(pkgByCode, 'P-000001', alphaSession),
          uploadTemplateDraftService(
            {
              templateId: alphaInitial.template.id,
              code: alphaInitial.template.code,
              name: 'Alpha Concurrent R998',
              description: `UI upload by ID round ${round}`,
              category: 'General',
              outputDocumentType: 'letter',
              filenamePattern: '{{matter.reference}}',
              availabilityRules: { sourceContexts: ['matter'] },
              fileName: `ui-upload-${round}.docx`,
              docxBase64: Buffer.from(bytesUpload).toString('base64'),
            },
            'P-000001',
            alphaSession,
          ),
        ]);
        uploadedBlobKeys.push(
          { ctx: ctxAlpha, storage: storageAlpha, key: imported.version.blobKey },
          { ctx: ctxAlpha, storage: storageAlpha, key: uploaded.version.blobKey },
        );
        expect(imported.template.id).toBe(alphaInitial.template.id);
        expect(uploaded.template.id).toBe(alphaInitial.template.id);
        const pair = [imported.version.versionNumber, uploaded.version.versionNumber].sort(
          (a, b) => a - b,
        );
        expect(pair).toEqual([round * 2, round * 2 + 1]);
      }

      const alphaVersions = await docRepo.listVersionsForTemplate(ctxAlpha, alphaInitial.template.id);
      expect(alphaVersions.map((v) => v.versionNumber).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 21 }, (_, idx) => idx + 1),
      );
      expect(
        (await docRepo.listVersionsForTemplate(ctxBravo, bravoInitial.template.id)).map(
          (v) => v.versionNumber,
        ),
      ).toEqual([1]);

      // Tampered cross-tenant ID in Alpha and forged tenant session
      await expect(
        docRepo.getTemplateById(ctxAlpha, bravoInitial.template.id),
      ).resolves.toBeNull();
      await expect(
        importTemplatePackageService(pkgByCode, 'P-000001', bravoSession),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
    } finally {
      for (const item of uploadedBlobKeys) {
        await item.storage.deleteObject(item.ctx, { blobKey: item.key }).catch(() => undefined);
      }
      await docRepo.offboardTenantData(ctxAlpha).catch(() => undefined);
      await docRepo.offboardTenantData(ctxBravo).catch(() => undefined);
    }
  });

  it('R999: importTemplatePackageService writes audit inside upload transaction and deletes the draft-<uuid> blob cleanly when audit fails', async () => {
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
    await docRepo.offboardTenantData(ctxAlpha).catch(() => undefined);
    await docRepo.offboardTenantData(ctxBravo).catch(() => undefined);

    const alphaSession = makeEntraSession('P-000001', tenantAlpha, ['partner', 'admin']);
    const bravoSession = makeEntraSession('P-000001', tenantBravo, ['partner', 'admin']);

    const bytesPkg = buildValidDocxArchive({
      paragraphs: [{ text: 'R999 Package Import Rollback {{matter.title}}' }],
    });
    const sha256 = crypto.createHash('sha256').update(bytesPkg).digest('hex');

    const pkg: TemplatePackageManifest = {
      packageFormatVersion: '1.0',
      exportedAt: '2026-12-07T10:00:00.000Z',
      template: {
        code: 'R999_PKG_ATOMIC',
        name: 'R999 Atomic Import Template',
        description: 'Tests rollback of version and blob on audit failure',
        category: 'General',
        tags: ['r999'],
        outputDocumentType: 'letter',
        filenamePattern: '{{matter.reference}}',
        availabilityRules: { sourceContexts: ['matter'] },
      },
      version: {
        engine: 'basic_merge',
        fileName: 'r999-import.docx',
        fileSha256: sha256,
        docxBase64: Buffer.from(bytesPkg).toString('base64'),
        fieldMappings: {},
        promptedFields: [],
        changeNote: 'Atomic import rollback test',
      },
    };

    try {
      const storageAlpha = getDocumentStorage(cfgAlpha as never);
      const putSpy = vi.spyOn(storageAlpha, 'putObject');
      const auditSpy = vi
        .spyOn(TenantAuditRepository.prototype, 'appendAuditEntries')
        .mockRejectedValueOnce(new Error('FORCED_R999_AUDIT_FAILURE'));

      await expect(
        importTemplatePackageService(pkg, 'P-000001', alphaSession),
      ).rejects.toThrow(/FORCED_R999_AUDIT_FAILURE/);
      auditSpy.mockRestore();

      const putResult = await putSpy.mock.results[0]?.value;
      putSpy.mockRestore();
      expect(putResult?.blobKey).toBeTruthy();
      expect(putResult.blobKey).toContain('draft-');

      // Uploaded blob was deleted on rollback
      await expect(
        storageAlpha.getObjectBytes(ctxAlpha, { blobKey: putResult.blobKey }),
      ).rejects.toThrow();

      // Zero template/version rows left behind in Alpha or Bravo
      expect(await docRepo.getTemplateByCode(ctxAlpha, 'R999_PKG_ATOMIC')).toBeNull();
      expect(await docRepo.listTemplates(ctxAlpha)).toEqual([]);
      expect(await docRepo.listTemplates(ctxBravo)).toEqual([]);

      // Forged tenant session rejects
      await expect(
        importTemplatePackageService(pkg, 'P-000001', bravoSession),
      ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
    } finally {
      await docRepo.offboardTenantData(ctxAlpha).catch(() => undefined);
      await docRepo.offboardTenantData(ctxBravo).catch(() => undefined);
    }
  });
});
