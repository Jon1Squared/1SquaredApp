import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantMigrationRunner,
  TenantPartyRepository,
  type TenantContext,
} from '@platform/core';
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
});
