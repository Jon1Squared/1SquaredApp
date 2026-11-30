import { NextRequest, NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createViewerBarrierContextInternal,
  expectedBlobContainerName,
  getPlatformTelemetryRecorder,
  toBarrierTargetKey,
} from '@platform/core';
import { MockSharePointGraphBackend } from '@platform/core/testing';
import { updateTenantRbacConfigAction } from '@/app/actions';
import { GET as matterDocumentsGet } from '@/app/api/matters/[id]/documents/route';
import { clearMatterExtractionCacheForTesting } from '@/app/api/matters/extract/route';
import { resetAddressLookupNotConfiguredWarningForTests } from '@/server/addressLookupService';
import {
  flushDocumentLifecycleSyncForTesting,
  resetDocumentStoreSingletonsForTesting,
} from '@/server/documentStoreServices';
import { isActionDenied } from '@/domain/actionResult';
import {
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  getHrAndRbacRepository,
  getPartyRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import {
  authorizeResource,
  guardedAction,
  guardedRoute,
} from '@/server/authorize';
import {
  setTestEntraSessionOverride,
  type EntraSessionPayload,
} from '@/server/entraAuth';
import { resolvePersonPermissionSet } from '@/server/rbacRuntime';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';

function makeSession(
  overrides: Partial<EntraSessionPayload> = {},
): EntraSessionPayload {
  return {
    personId: 'P-000002', // Dafydd Evans — fee_earner
    tenantId: 'not-a-law-firm',
    oid: '00000000-0000-4000-8000-000000000002',
    tid: '00000000-0000-4000-8000-000000000099',
    sub: 'P-000002',
    email: 'dafydd.evans@notalawfirm.example',
    displayName: 'Dafydd Evans',
    entraRoles: [],
    mappedRoles: ['fee_earner'],
    entraGroups: [],
    mfaVerified: true,
    amr: ['pwd', 'mfa'],
    authenticatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    ...overrides,
  };
}

describe('S0-02: authorize.ts runtime enforcement (ADR 0025)', () => {
  beforeEach(() => {
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(null);
  });

  afterEach(() => {
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(null);
    vi.restoreAllMocks();
  });

  it('1. no session gives UNAUTHENTICATED for enforcedBy: "action", and fn is not called', async () => {
    setTestEntraSessionOverride(undefined);
    const fn = vi.fn<() => { ok: boolean }>(() => ({ ok: true }));

    const result = await guardedAction('updateTenantRbacConfigAction', fn);
    expect(fn).not.toHaveBeenCalled();
    expect(isActionDenied(result)).toBe(true);
    if (isActionDenied(result)) {
      expect(result.code).toBe('UNAUTHENTICATED');
      expect(result.error).toMatch(/^UNAUTHENTICATED:/);
    }
  });

  it('2. a missing permission gives FORBIDDEN for enforcedBy: "action", and fn is not called', async () => {
    // P-000002 is fee_earner and does not hold rbac:manage_config
    setTestEntraSessionOverride(makeSession());
    const fn = vi.fn<() => { ok: boolean }>(() => ({ ok: true }));

    const result = await guardedAction('updateTenantRbacConfigAction', fn);
    expect(fn).not.toHaveBeenCalled();
    expect(isActionDenied(result)).toBe(true);
    if (isActionDenied(result)) {
      expect(result.code).toBe('FORBIDDEN');
      expect(result.error).toContain('rbac:manage_config');
    }

    // Pilot server action updateTenantRbacConfigAction also returns ActionDenied
    const pilotRes = await updateTenantRbacConfigAction({});
    expect(isActionDenied(pilotRes)).toBe(true);
    expect(pilotRes.ok).toBe(false);
    expect(pilotRes.code).toBe('FORBIDDEN');
  });

  it('3. an MFA-required key with mfaVerified: false gives MFA_REQUIRED', async () => {
    // P-000004 (Catrin Williams) is admin and holds rbac:manage_config, which has requiresMfa: true
    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000004',
        sub: 'P-000004',
        oid: '00000000-0000-4000-8000-000000000004',
        email: 'catrin.williams@notalawfirm.example',
        displayName: 'Catrin Williams',
        mappedRoles: ['admin'],
        mfaVerified: false,
        amr: ['pwd'],
      }),
    );

    const fn = vi.fn<() => { ok: boolean }>(() => ({ ok: true }));
    const result = await guardedAction('updateTenantRbacConfigAction', fn);
    expect(fn).not.toHaveBeenCalled();
    expect(isActionDenied(result)).toBe(true);
    if (isActionDenied(result)) {
      expect(result.code).toBe('MFA_REQUIRED');
      expect(result.error).toMatch(/^MFA_REQUIRED:/);
    }
  });

  it('4. a viewing-as role or previewRole never grants a permission (ADR 0013)', async () => {
    const store = loadCommittedSeedStore() as ReturnType<typeof loadCommittedSeedStore> & {
      activeViewingRoleByUser?: Record<string, string>;
    };
    const feeEarner = store.people.find((p) => p.id === 'P-000002') as
      | ((typeof store.people)[number] & { activeViewingRole?: string })
      | undefined;
    const prevViewingRole = feeEarner?.activeViewingRole;
    const prevStoreViewingMap = store.activeViewingRoleByUser;
    if (feeEarner) {
      feeEarner.activeViewingRole = 'admin';
    }
    store.activeViewingRoleByUser = {
      ...(store.activeViewingRoleByUser ?? {}),
      'P-000002': 'admin',
    };

    try {
      setTestEntraSessionOverride(makeSession());
      const fn = vi.fn<(_args: { previewRole?: string }) => { ok: boolean }>(
        () => ({
          ok: true,
        }),
      );

      const result = await guardedAction('updateTenantRbacConfigAction', () =>
        fn({ previewRole: 'admin' }),
      );
      expect(fn).not.toHaveBeenCalled();
      expect(isActionDenied(result)).toBe(true);
      if (isActionDenied(result)) {
        expect(result.code).toBe('FORBIDDEN');
      }
    } finally {
      if (feeEarner) {
        feeEarner.activeViewingRole = prevViewingRole;
      }
      store.activeViewingRoleByUser = prevStoreViewingMap;
    }
  });

  it('5. the tenant context comes from the session, and a tenantId passed in arguments is ignored (forged tenant claim)', async () => {
    const baseCfg = getActiveTenantRawBaseConfig();
    setActiveTenantConfigForTesting(baseCfg);

    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000004',
        sub: 'P-000004',
        email: 'catrin.williams@notalawfirm.example',
        displayName: 'Catrin Williams',
        mappedRoles: ['admin'],
        mfaVerified: true,
      }),
    );

    const callerSuppliedArg = { tenantId: 'forged-other-tenant' };
    const observed = await guardedAction(
      'updateTenantRbacConfigAction',
      (actor) => ({
        argTenantId: callerSuppliedArg.tenantId,
        resolvedTenantId: actor.tenantContext.tenantId,
        permissionsTenantId: actor.permissions.tenantId,
      }),
    );

    expect(observed.resolvedTenantId).toBe('not-a-law-firm');
    expect(observed.permissionsTenantId).toBe('not-a-law-firm');
    expect(observed.resolvedTenantId).not.toBe(callerSuppliedArg.tenantId);

    // Forged session claiming another tenant is rejected by resolveCurrentTenantContext
    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000004',
        sub: 'P-000004',
        tenantId: 'other-tenant-id',
        mappedRoles: ['admin'],
        mfaVerified: true,
      }),
    );

    await expect(
      guardedAction('updateTenantRbacConfigAction', () => ({ ok: true })),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
  });

  it('6. enforcedBy: "service" policies still require sign-in and pass return values and thrown errors through unchanged, while S0-10 finance credit-control actions enforce finance:credit_control', async () => {
    // Unauthenticated calls to enforcedBy: 'service' throw UNAUTHENTICATED without calling fn
    setTestEntraSessionOverride(undefined);
    const serviceFn = vi.fn(() => 'service-result');
    await expect(guardedAction('saveMatterAction', serviceFn)).rejects.toThrow(
      /UNAUTHENTICATED/i,
    );
    expect(serviceFn).not.toHaveBeenCalled();

    // Unauthenticated calls to enforcedBy: 'action' return ActionDenied UNAUTHENTICATED
    const billFn = vi.fn(() => ({ customShape: 42 }));
    const unauthBillRes = await guardedAction('requestMatterBillAction', billFn);
    expect(billFn).not.toHaveBeenCalled();
    expect(isActionDenied(unauthBillRes)).toBe(true);
    if (isActionDenied(unauthBillRes)) {
      expect(unauthBillRes.code).toBe('UNAUTHENTICATED');
    }

    // Authenticated fee_earner (P-000002) lacks finance:credit_control -> ActionDenied FORBIDDEN
    setTestEntraSessionOverride(makeSession());
    const deniedBillRes = await guardedAction('requestMatterBillAction', billFn);
    expect(billFn).not.toHaveBeenCalled();
    expect(isActionDenied(deniedBillRes)).toBe(true);
    if (isActionDenied(deniedBillRes)) {
      expect(deniedBillRes.code).toBe('FORBIDDEN');
    }

    // Authenticated partner (P-000001) holds finance:credit_control -> allowed
    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000001',
        sub: 'P-000001',
        mappedRoles: ['partner'],
      }),
    );
    const okRes = await guardedAction('requestMatterBillAction', () => ({
      customShape: 42,
    }));
    expect(okRes).toEqual({ customShape: 42 });

    await expect(
      guardedAction('saveMatterAction', () => {
        throw new Error('CUSTOM_SERVICE_VALIDATION_FAILURE');
      }),
    ).rejects.toThrow('CUSTOM_SERVICE_VALIDATION_FAILURE');
  });

  it('7. a service that resolves permissions without passing mfaVerified sees the session’s real MFA state', async () => {
    const store = loadCommittedSeedStore();
    const adminPerson = store.people.find((p) => p.id === 'P-000004')!;

    // Session with mfaVerified: true
    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000004',
        sub: 'P-000004',
        mappedRoles: ['admin'],
        mfaVerified: true,
      }),
    );

    const mfaTrueResult = await guardedAction('saveMatterAction', () => {
      // Service resolves permissions without passing mfaVerified or context
      const perms = resolvePersonPermissionSet(adminPerson, {
        allPeople: store.people,
        teams: store.teams,
      });
      return {
        mfaVerified: perms.mfaVerified,
        adminAccessPendingMfa: perms.mfaPendingPermissions.has('admin:access'),
      };
    });
    expect(mfaTrueResult.mfaVerified).toBe(true);
    expect(mfaTrueResult.adminAccessPendingMfa).toBe(false);

    // Session with mfaVerified: false
    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000004',
        sub: 'P-000004',
        mappedRoles: ['admin'],
        mfaVerified: false,
      }),
    );

    const mfaFalseResult = await guardedAction('saveMatterAction', () => {
      const perms = resolvePersonPermissionSet(adminPerson, {
        allPeople: store.people,
        teams: store.teams,
      });
      return {
        mfaVerified: perms.mfaVerified,
        adminAccessPendingMfa: perms.mfaPendingPermissions.has('admin:access'),
      };
    });
    expect(mfaFalseResult.mfaVerified).toBe(false);
    expect(mfaFalseResult.adminAccessPendingMfa).toBe(true);
  });

  it('8. guardedRoute passes params through, and the matter documents route’s existing 401/403 responses are unchanged', async () => {
    const wrapped = guardedRoute(
      'GET /api/matters/[id]/documents',
      async (_req: Request, context: { params: Promise<{ id: string }> }) => {
        const { id } = await context.params;
        return NextResponse.json({ receivedId: id });
      },
    );

    setTestEntraSessionOverride(makeSession());
    const customRes = await wrapped(
      new Request('http://localhost:3000/api/matters/MAT-999/documents'),
      { params: Promise.resolve({ id: 'MAT-999' }) },
    );
    expect(await customRes.json()).toEqual({ receivedId: 'MAT-999' });

    // Real matter documents route keeps its existing 401 body when unauthenticated
    setTestEntraSessionOverride(undefined);
    const unauthRes = await matterDocumentsGet(
      new NextRequest('http://localhost:3000/api/matters/M-000001/documents', {
        headers: { 'x-correlation-id': 'test-corr-id-401' },
      }),
      { params: Promise.resolve({ id: 'M-000001' }) },
    );
    expect(unauthRes.status).toBe(401);
    const unauthBody = (await unauthRes.json()) as {
      ok: boolean;
      code: string;
    };
    expect(unauthBody.ok).toBe(false);
    expect(unauthBody.code).toBe('reauthentication_required');

    // And existing 403 access_denied response is unchanged
    setTestEntraSessionOverride(makeSession());
    const forbiddenRes = await matterDocumentsGet(
      new NextRequest(
        'http://localhost:3000/api/matters/M-000001/documents?action=download&locationId=bad-loc&itemId=bad-item',
        {
          headers: { 'x-correlation-id': 'test-corr-id-403' },
        },
      ),
      { params: Promise.resolve({ id: 'M-000001' }) },
    );
    expect(forbiddenRes.status).toBe(403);
    const forbiddenBody = (await forbiddenRes.json()) as {
      ok: boolean;
      code: string;
    };
    expect(forbiddenBody.ok).toBe(false);
    expect(forbiddenBody.code).toBe('access_denied');
  });

  it('9. the denial log contains correlationId, tenantId, action and code, and no personal name or email address', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000002',
        email: 'dafydd.evans@notalawfirm.example',
        displayName: 'Dafydd Evans',
      }),
    );

    const res = await guardedAction('updateTenantRbacConfigAction', () => ({
      ok: true,
    }));
    expect(isActionDenied(res)).toBe(true);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const loggedRaw = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(loggedRaw).not.toContain('Dafydd');
    expect(loggedRaw).not.toContain('Evans');
    expect(loggedRaw).not.toContain('dafydd.evans@notalawfirm.example');
    expect(loggedRaw).not.toContain('P-000002');

    const parsed = JSON.parse(loggedRaw) as {
      event: string;
      correlationId: string;
      tenantId: string;
      action: string;
      code: string;
    };
    expect(parsed.event).toBe('authorisation.denied');
    expect(parsed.tenantId).toBe('not-a-law-firm');
    expect(parsed.action).toBe('updateTenantRbacConfigAction');
    expect(parsed.code).toBe('FORBIDDEN');
    expect(parsed.correlationId).toMatch(/^corr-act-/);
  });

  it('10. a telemetry emitter failure never turns a denial into a 500: the original FORBIDDEN still reaches the caller (R432)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unsubscribe = getPlatformTelemetryRecorder().subscribe((entry) => {
      if (entry.eventName === 'authorisation.denied') {
        throw new Error('TELEMETRY_SINK_DOWN: invented emitter failure');
      }
    });
    try {
      setTestEntraSessionOverride(makeSession());
      const fn = vi.fn<() => { ok: boolean }>(() => ({ ok: true }));

      const result = await guardedAction('updateTenantRbacConfigAction', fn);
      expect(fn).not.toHaveBeenCalled();
      expect(isActionDenied(result)).toBe(true);
      if (isActionDenied(result)) {
        expect(result.code).toBe('FORBIDDEN');
        expect(result.error).toMatch(/^FORBIDDEN:/);
        expect(result.error).toContain('rbac:manage_config');
      }

      // The denial log is still written, and the telemetry failure is logged without content
      const events = warnSpy.mock.calls.map(
        (call) => (JSON.parse(String(call[0])) as { event: string }).event,
      );
      expect(events).toEqual(['telemetry.emit_failed', 'authorisation.denied']);
      expect(String(warnSpy.mock.calls[0]?.[0])).not.toContain(
        'invented emitter failure',
      );
    } finally {
      unsubscribe();
    }
  });

  it('authorizeResource enforces restricted staff matter access via canAccessMatter', async () => {
    setTestEntraSessionOverride(makeSession());
    await guardedAction('saveMatterAction', (actor) => {
      const barrierCtx = createViewerBarrierContextInternal({
        tenantId: 'not-a-law-firm',
        viewerId: actor.personId,
        coveredTargetKeys: [
          toBarrierTargetKey('matter', 'M-OPEN-1'),
          toBarrierTargetKey('matter', 'M-STAFF-1'),
        ],
      });
      // Standard matter is accessible
      expect(() =>
        authorizeResource(actor.permissions, {
          id: 'M-OPEN-1',
          isStaffMatter: false,
        }, barrierCtx),
      ).not.toThrow();

      // Restricted staff matter where P-000002 is not on the allow-list is denied
      expect(() =>
        authorizeResource(actor.permissions, {
          id: 'M-STAFF-1',
          isStaffMatter: true,
          restrictedAccessUserIds: ['P-000001'],
        }, barrierCtx),
      ).toThrow(/permission to access this matter/i);
    });
  });

  it('R518: guardedRoute rejects unauthenticated callers for service routes, and both wrappers enforce declared service policy keys without blocking non-MFA calls', async () => {
    // 1. Unauthenticated call to an enforcedBy: 'service' route returns 401 without calling handler
    setTestEntraSessionOverride(undefined);
    const serviceRouteHandler = vi.fn(() => NextResponse.json({ ok: true }));
    const wrappedServiceRoute = guardedRoute(
      'GET /api/document-stores',
      serviceRouteHandler,
    );
    const unauthRouteRes = await wrappedServiceRoute(
      new NextRequest('http://localhost:3000/api/document-stores'),
    );
    expect(serviceRouteHandler).not.toHaveBeenCalled();
    expect(unauthRouteRes.status).toBe(401);

    // 2. Authenticated fee_earner (P-000002) lacks all keys on GET /api/document-stores -> 403 without calling handler
    setTestEntraSessionOverride(makeSession());
    const forbiddenRouteRes = await wrappedServiceRoute(
      new NextRequest('http://localhost:3000/api/document-stores'),
    );
    expect(serviceRouteHandler).not.toHaveBeenCalled();
    expect(forbiddenRouteRes.status).toBe(403);

    // 3. Authenticated finance user (P-000009) lacks matter:create/matter:edit on saveMatterAction ('service') -> FORBIDDEN before fn runs
    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000009',
        sub: 'P-000009',
        email: 'finance@notalawfirm.example',
        displayName: 'Finance Manager',
        mappedRoles: ['finance'],
      }),
    );
    const saveMatterFn = vi.fn(() => ({ matter: null }));
    const deniedServiceAction = await guardedAction('saveMatterAction', saveMatterFn);
    expect(saveMatterFn).not.toHaveBeenCalled();
    expect(isActionDenied(deniedServiceAction)).toBe(true);
    if (isActionDenied(deniedServiceAction)) {
      expect(deniedServiceAction.code).toBe('FORBIDDEN');
    }

    // 4. Coarse service pre-check allows non-MFA calls through when actor holds a declared key (leaving MFA checks to the service)
    setTestEntraSessionOverride(
      makeSession({
        personId: 'P-000004',
        sub: 'P-000004',
        mappedRoles: ['admin'],
        mfaVerified: false,
      }),
    );
    const docGenFn = vi.fn(() => ({ passedToService: true }));
    const forwardedToService = await guardedAction(
      'updateDocumentGenerationConfigAction',
      docGenFn,
    );
    expect(docGenFn).toHaveBeenCalledTimes(1);
    expect(forwardedToService).toEqual({ passedToService: true });
  });

  it('R561: guardedAction coarse service pre-check reads rbacConfig.relationshipGrants dynamically rather than hard-coding lineManagerId', async () => {
    const rawBase = structuredClone(
      getActiveTenantRawBaseConfig() as Record<string, unknown>,
    );
    const seedStore = loadCommittedSeedStore();
    const partyRepo = getPartyRepository();
    const hrRepo = getHrAndRbacRepository();
    const tenantCfg = getActiveTenantConfiguration();
    const setupCtx = {
      tenantId: tenantCfg.tenantId,
      actorId: 'P-000004',
      actorName: 'Huw Pritchard',
      actorEmail: 'huw.pritchard@notalawfirm.example',
      actorRoles: ['admin'],
      mfaVerified: true,
      hostingMode: tenantCfg.hostingMode,
      environment: tenantCfg.environment,
      correlationId: 'corr-r561-setup',
      postgresDatabaseName: 'pg_tenant_not_a_law_firm_test',
      blobContainerName: expectedBlobContainerName(
        tenantCfg.tenantId,
        tenantCfg.environment,
      ),
      keyVaultSecretPrefix: 'kv-not-a-law-firm-test',
    };
    const p9Orig = structuredClone(seedStore.people.find((p) => p.id === 'P-000009')!);
    const p10Orig = structuredClone(seedStore.people.find((p) => p.id === 'P-000010')!);
    const origRbacOverride = await hrRepo.getRbacConfigOverride<
      Record<string, unknown>
    >(setupCtx);

    try {
      // 1. P-000009 (finance role, lacks employee:edit_core / contact:*) IS lineManagerId for P-000010,
      //    but configured rbac.relationshipGrants is [] -> must be FORBIDDEN when line-manager grant is removed
      await partyRepo.putPerson(setupCtx, {
        ...p10Orig,
        employment: {
          ...p10Orig.employment!,
          lineManagerId: 'P-000009',
        },
      });
      await hrRepo.putRbacConfigOverride(setupCtx, { relationshipGrants: [] });
      setActiveTenantConfigForTesting({
        ...rawBase,
        rbac: {
          ...((rawBase.rbac as Record<string, unknown>) ?? {}),
          relationshipGrants: [],
        },
      });

      setTestEntraSessionOverride(
        makeSession({
          personId: 'P-000009',
          sub: 'P-000009',
          email: 'finance@notalawfirm.example',
          displayName: 'Finance Manager',
          mappedRoles: ['finance'],
        }),
      );

      const deniedFn = vi.fn(() => ({ reached: true }));
      const deniedRes = await guardedAction('savePersonAction', deniedFn);
      expect(deniedFn).not.toHaveBeenCalled();
      expect(isActionDenied(deniedRes)).toBe(true);
      if (isActionDenied(deniedRes)) {
        expect(deniedRes.code).toBe('FORBIDDEN');
      }

      // 2. Configure relationshipGrants with is_supporting_target_fee_earner -> ['employee:edit_core']
      //    and remove lineManagerId, giving P-000009 supportsIds: ['P-000010'] -> must be allowed
      await partyRepo.putPerson(setupCtx, p10Orig);
      await partyRepo.putPerson(setupCtx, {
        ...p9Orig,
        supportsIds: ['P-000010'],
      });
      const supportGrant = [
        {
          relationship: 'is_supporting_target_fee_earner',
          permissions: ['employee:edit_core'],
        },
      ];
      await hrRepo.putRbacConfigOverride(setupCtx, {
        relationshipGrants: supportGrant as never,
      });
      setActiveTenantConfigForTesting({
        ...rawBase,
        rbac: {
          ...((rawBase.rbac as Record<string, unknown>) ?? {}),
          relationshipGrants: supportGrant,
        },
      });

      const allowedFn = vi.fn(() => ({ reached: true }));
      const allowedRes = await guardedAction('savePersonAction', allowedFn);
      expect(allowedFn).toHaveBeenCalledTimes(1);
      expect(allowedRes).toEqual({ reached: true });
    } finally {
      await partyRepo.putPerson(setupCtx, p9Orig).catch(() => undefined);
      await partyRepo.putPerson(setupCtx, p10Orig).catch(() => undefined);
      if (origRbacOverride) {
        await hrRepo
          .putRbacConfigOverride(setupCtx, origRbacOverride)
          .catch(() => undefined);
      } else {
        await hrRepo.deleteRbacConfigOverride(setupCtx).catch(() => undefined);
      }
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(undefined);
    }
  });

  it('R533: guards test-only helper exports so calling them outside NODE_ENV=test throws', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const mockBackend = new MockSharePointGraphBackend();
    (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
    try {
      expect(() => clearMatterExtractionCacheForTesting()).toThrow(/test/i);
      expect(() => resetAddressLookupNotConfiguredWarningForTests()).toThrow(
        /test/i,
      );
      expect(() => resetDocumentStoreSingletonsForTesting()).toThrow(/test/i);
      await expect(flushDocumentLifecycleSyncForTesting()).rejects.toThrow(
        /test/i,
      );
      expect(() =>
        mockBackend.injectSharingLinkForTesting({
          tenantId: 'not-a-law-firm',
          siteId: 'site-1',
          driveId: 'drive-1',
          itemId: 'item-1',
          link: {
            linkId: 'lnk-1',
            scope: 'anonymous',
            type: 'view',
          },
        }),
      ).toThrow(/test/i);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
    }
  });
});
